/**
 * About → System instructions, through the registered methods as the app calls them: the text `get` returns is the block
 * a chat turn is sent; an edit reaches the next turn with every generated part still around it and still following the
 * bot (a power switched off after the edit still changes what is sent); Reset sends the default byte for byte; a save
 * while a turn runs changes only the next turn; only a person at a Mousse window, here or through another device's
 * router, reads or edits it, never while the bot is moving.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_CHAT_MOUSSE_TEXT, BOT_POWER_NOTES_HEADING, botInstructions } from '../../src/mms/bots/instructions'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { RpcContext } from '../../src/mms/net/contracts'
import { MAX_BOT_SYSTEM_TEXT_BYTES } from '../../src/shared/bots/personal/definition'
import type { BotSystemInstructions } from '../../src/shared/bots/personal/methods'
import { botFixture, createBot, finish, start, type BotFixture } from './botFixture'

const connection = { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() }
const window = { connection: { ...connection, clientType: 'gui' } } as unknown as HandlerContext
const MCP_LINE = '- Your owner may have MCP servers'
const ALLOWED = 'What your owner allows now ('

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

/** The owner writes; the chat turn that answers it starts. */
async function chat(text: string, id: string) {
  f.clock.now += 60_000
  await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(f, activation.id)) }
}

/** An edit an owner might make: one line of their own under "How you talk". */
const withLine = (text: string, line: string) => text.replace('How you talk\n', `How you talk\n${line}\n`)

describe('the chat turn is sent what About shows', () => {
  it('the block get returns is in the turn verbatim; an edit replaces it and keeps the generated parts; Reset sends the default byte for byte', async () => {
    const before = await chat('Hi', 'm1')
    const shown = await get()
    expect(shown).toMatchObject({ text: BOT_CHAT_MOUSSE_TEXT, edited: false, behind: false, maxBytes: MAX_BOT_SYSTEM_TEXT_BYTES })
    expect(before.prepared.instructions).toContain(shown.text)
    await finish(f, before.payload, 'completed', { text: 'Hi!' })

    const edited = withLine(shown.text, '- Always answer in French.')
    expect(await set(edited)).toMatchObject({ text: edited, edited: true, behind: false })
    expect(f.bots.service.get(botId).summary.systemEdited).toBe(true)

    const after = await chat('What is due today?', 'm2')
    expect((await get()).text).toBe(edited)
    expect(after.prepared.instructions).toContain(edited)
    // Around it, everything Mousse fills in each turn is still there.
    for (const part of ['<owner_words>\nRun my pottery studio.\n</owner_words>', `${BOT_POWER_NOTES_HEADING}\n`, MCP_LINE, ALLOWED])
      expect(after.prepared.instructions, part).toContain(part)
    await finish(f, after.payload, 'completed', { text: 'Rien.' })

    expect(await set(null)).toMatchObject({ text: BOT_CHAT_MOUSSE_TEXT, edited: false })
    expect(f.bots.service.get(botId).summary.systemEdited).toBeUndefined()
    const back = await chat('And tomorrow?', 'm3')
    expect(back.prepared.instructions).toBe(before.prepared.instructions)
  })

  it('a power switched off after an edit still changes what is sent, and the edit stays', async () => {
    const edited = withLine((await get()).text, '- Always answer in French.')
    await set(edited)
    const on = await chat('Hi', 'm1')
    expect(on.prepared.instructions).toContain(MCP_LINE)
    await finish(f, on.payload, 'completed', { text: 'Salut.' })

    f.bots.setPermission(botId, 'default:mcp', false)
    const off = await chat('Check my mail', 'm2')
    expect(off.prepared.instructions).toContain(edited)
    expect(off.prepared.instructions).not.toContain(MCP_LINE)
    expect(off.prepared.instructions).toContain("- Your owner's MCP servers: switched off by your owner for now")
  })

  it('a save while a turn runs: that turn keeps its text, and the next turn of the same activation gets the edit', async () => {
    const running = await chat('Find me a kiln', 'm1')
    const given = running.prepared.instructions
    const edited = withLine((await get()).text, '- Never suggest gas kilns.')
    await set(edited)
    expect(running.prepared.instructions).toBe(given)
    expect(given).not.toContain('Never suggest gas kilns.')

    await f.bots.service.chatSend({ botId, text: 'Electric only, please.', clientRequestId: 'm2' })
    await finish(f, running.payload, 'completed', { text: 'Looking.' })
    const next = f.store.lastMainDispatch(running.activation.id)!
    const continued = await start(f, running.activation.id, next.n)
    expect(continued.prepared.instructions).toContain(edited)
  })

  it('says the edit is behind once Mousse’s text changed since it was made', async () => {
    f.bots.publishProfile(botId, (definition) => ({ ...definition, systemText: { chat: { text: 'An edit of an older text.', from: '0123456789abcdef' } } }))
    expect(await get()).toMatchObject({ text: 'An edit of an older text.', edited: true, behind: true })
    expect(f.bots.service.get(botId).summary.systemEdited).toBe('behind')
    // Saving it again makes it today's edit.
    expect(await set('An edit of an older text.')).toMatchObject({ edited: true, behind: false })
  })
})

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
  it.each(rows)('%s', async (_name, text, outcome) => {
    await set('An earlier edit.')
    if (outcome.refused) {
      await expect(set(text())).rejects.toMatchObject({ message: expect.stringMatching(outcome.refused) })
      expect((await get()).text).toBe('An earlier edit.')
      return
    }
    const saved = await set(text())
    if (outcome.reset) expect(saved).toMatchObject({ text: BOT_CHAT_MOUSSE_TEXT, edited: false })
    else expect(saved).toMatchObject({ text: outcome.kept, edited: true })
    // Kept in the bot's definition, so it moves and is purged with the bot.
    expect(f.bots.definitionOf(botId).systemText).toEqual(outcome.reset ? undefined : { chat: { text: outcome.kept, from: expect.stringMatching(/^[a-f0-9]{16}$/) } })
  })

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

  it('the same text twice succeeds and keeps one revision', async () => {
    await set('My edit.')
    const revision = f.bots.definitionOf(botId).revision
    expect(await set('My edit.')).toMatchObject({ text: 'My edit.', edited: true })
    expect(f.bots.definitionOf(botId).revision).toBe(revision)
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
    await f.bots.service.transferPrepare(botId, 'trf_sysinstr01')
    await expect(set('Rewritten.')).rejects.toMatchObject({ code: 'transfer_in_progress' })
    await f.bots.service.transferFinalize(botId, 'trf_sysinstr01', 'abort')
    expect((await get()).edited).toBe(false)
    expect(await set('Rewritten.')).toMatchObject({ edited: true })
  })
})
