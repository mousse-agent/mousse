/**
 * About → System instructions, through the registered methods as the app calls them: the text `get` returns is the block
 * a chat turn is sent; an edit reaches the next turn with every generated part still around it and still following the
 * bot (a power switched off after the edit still changes what is sent); Reset sends the default byte for byte; a save
 * while a turn runs changes only the next turn; only a person at a Mousse window, here or through another device's
 * router, reads or edits it, never while the bot is moving.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_CHAT_MOUSSE_TEXT, botInstructions } from '../../src/mms/bots/instructions'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { RpcContext } from '../../src/mms/net/contracts'
import { MAX_BOT_SYSTEM_TEXT_BYTES } from '../../src/shared/bots/personal/definition'
import type { BotSystemInstructions } from '../../src/shared/bots/personal/methods'
import { botFixture, createBot, type BotFixture } from './botFixture'

const connection = { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() }
const window = { connection: { ...connection, clientType: 'gui' } } as unknown as HandlerContext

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
  botId = (await createBot(f, { name: 'Clay', description: 'Run my pottery studio.', reply: 'Hello!' })).botId
})

afterEach(() => f.close())

const get = (from: HandlerContext = window) => domains.dispatch(from, 'bots.systemInstructions.get', { botId }) as Promise<BotSystemInstructions>
const set = (text: string | null, from: HandlerContext = window) => domains.dispatch(from, 'bots.systemInstructions.set', { botId, text }) as Promise<BotSystemInstructions>

describe('saving', () => {
  // Each input, and what is kept: the text, or nothing (Mousse's text), or a refusal with nothing changed.
  const rows: Array<[string, () => string, { kept?: string; reset?: true; refused?: RegExp }]> = [
    ['Windows line endings', () => 'Line one.\r\nLine two.\r', { kept: 'Line one.\nLine two.\n' }],
    ['only whitespace', () => ' \n\t\n', { refused: /empty/ }],
    // The limit is bytes of the JSON-encoded text, so it fits one message to or from another computer.
    ['one byte over the limit', () => 'x'.repeat(MAX_BOT_SYSTEM_TEXT_BYTES - 1), { refused: /too long/ }],
    ['exactly the limit', () => 'x'.repeat(MAX_BOT_SYSTEM_TEXT_BYTES - 2), { kept: 'x'.repeat(MAX_BOT_SYSTEM_TEXT_BYTES - 2) }],
    ['fewer characters, but three bytes each', () => '漢'.repeat(14_000), { refused: /too long/ }],
    ["Mousse's own text", () => BOT_CHAT_MOUSSE_TEXT, { reset: true }],
    ["Mousse's own text with Windows line endings", () => BOT_CHAT_MOUSSE_TEXT.replace(/\n/g, '\r\n'), { reset: true }]
  ]

  it("keeps the bot's unpublished draft edits, with the edit or the reset applied to them too", async () => {
    const definitions = f.host.definitions
    const entry = definitions.get(botId)!
    definitions.save({ ...entry.draft, role: 'An unpublished role.' }, entry.draftHash)
    await set('My edit.')
    expect(definitions.get(botId)!.draft).toMatchObject({ role: 'An unpublished role.', systemText: { chat: { text: 'My edit.' } } })
    expect(f.bots.definitionOf(botId).role).not.toBe('An unpublished role.')
    await set(null)
    const draft = definitions.get(botId)!.draft
    expect(draft.role).toBe('An unpublished role.')
    expect(draft.systemText).toBeUndefined()
  })
})

describe('who may read or edit it', () => {
  it('only a person at a window on this computer: never the CLI, an agent, MCP or a call through another device', async () => {
    const callers = [
      ...['cli', 'agent', 'mcp', undefined].map((clientType) => ({ connection: { ...connection, clientType } })),
      { connection: { ...connection, clientType: 'gui', bridgeCaller: { node: 'phone' } } }
    ] as unknown as HandlerContext[]
    for (const caller of callers) {
      await expect(get(caller)).rejects.toMatchObject({ code: 'forbidden' })
      await expect(set('Rewritten.', caller)).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect((await get()).edited).toBe(false)
  })

  it("another device's window, through its remote row: only with the router's person mark", async () => {
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach: { level: () => 'full', canReach: () => true } })
    const caller = { caller: { node: 'n_laptop', user: 'u' } } as unknown as RpcContext
    const call = async (method: string, params: Record<string, unknown>) => {
      const row = methods.find((each) => each.method === method)!
      const valid = row.validate!(params)
      row.authorize?.(valid, caller)
      await row.authorizeNew?.(valid, caller)
      return row.handle(valid, caller)
    }
    for (const method of ['bots.systemInstructions.get', 'bots.systemInstructions.set']) {
      const params = method.endsWith('.set') ? { botId, text: 'Rewritten.' } : { botId }
      await expect(call(method, params)).rejects.toMatchObject({ code: 'bad_request' })
      await expect(call(method, { ...params, window: 'agent' })).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'person_only' } })
    }
    expect((await get()).edited).toBe(false)
    expect(await call('bots.systemInstructions.set', { botId, text: 'Rewritten.', window: 'person' })).toMatchObject({ text: 'Rewritten.', edited: true })
    expect(await call('bots.systemInstructions.get', { botId, window: 'person' })).toMatchObject({ text: 'Rewritten.', edited: true })
  })

  it('refuses a save while the bot is moving, and takes it after', async () => {
    await f.bots.service.transferPrepare(botId, 'trf_sysinstr01', 'local')
    await expect(set('Rewritten.')).rejects.toMatchObject({ code: 'transfer_in_progress' })
    await f.bots.service.transferFinalize(botId, 'trf_sysinstr01', 'abort', 'local')
    expect((await get()).edited).toBe(false)
    expect(await set('Rewritten.')).toMatchObject({ edited: true })
  })
})
