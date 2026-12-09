/**
 * Bot Phase 1 §5.11: the Bot UI's methods (`bots.personal.v2`), driven through the domain registry
 * over a real engine. Every method validates exact keys and values; together they take a bot from
 * creation through its chat, an ask, About and its menu to deletion; and no result or event ever
 * carries a model or an instance id.
 */
import { mkdirSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { faceKeyOf } from '../../src/mms/bots/facePicture'
import { registerPersonalBotMethods } from '../../src/mms/bots/registerMethods'
import { DomainHandlerRegistry } from '../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import type { BotChatMessage, BotDetail, BotSummary } from '../../src/shared/bots/personal/chat'
import { BOTS_ELSEWHERE_METHODS, BOTS_PERSONAL_V2_METHODS, BOTS_WORK_METHODS, MAX_BOT_CHAT_ATTACHMENT_BYTES, type BotModelOption } from '../../src/shared/bots/personal/methods'
import { slotsAllOn } from '../../src/shared/bots/personal/modelSlots'
import { botFixture, flush, removeCommands, runDispatch, start, finish, type BotFixture } from './botFixture'
import { PresentationState } from '../../src/main/mms/PresentationState'

/** Opus on a Claude subscription, and the same model through a paid API key. */
const OPUS_SUB: BotModelOption = { instanceId: 'claude', entry: 'Claude Code', model: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'] }
const OPUS_KEY: BotModelOption = { instanceId: 'pi:key', entry: 'Anthropic API', model: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'] }
const OPUS_PICK = { instanceId: 'claude', model: 'opus' }
const ALL_OPUS = slotsAllOn(OPUS_PICK)

const context = { connection: { id: 'c', binding: { profileId: 'p1', epoch: 1 }, capabilities: new Set<string>() } } as unknown as HandlerContext
const LOOK = { colour: 'teal', accessory: 'cap' }

let f: BotFixture
let domains: DomainHandlerRegistry
let seen: unknown[]

const call = <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> =>
  domains.dispatch(context, method, params).then((result) => {
    seen.push(result)
    return result as T
  })

beforeEach(() => {
  f = botFixture()
  domains = new DomainHandlerRegistry()
  registerPersonalBotMethods(domains, () => f.bots.service)
  seen = []
  for (const event of ['message', 'changed', 'activity']) f.bots.events.on(event, (payload: unknown) => seen.push({ event, payload }))
})

afterEach(() => f.close())

/** No payload names a model or an instance (§5.11). */
function expectNoModel(values: unknown[]): void {
  const text = JSON.stringify(values)
  expect(text).not.toContain('some/model')
  expect(text).not.toContain('pi:openrouter')
  expect(text).not.toContain('instanceId')
}

async function created(): Promise<string> {
  const { bot } = await call<{ bot: BotSummary }>('bots.create', { look: LOOK, description: 'Read my invoices and sum them up.', clientRequestId: 'c1' })
  const [first] = f.store.laneActivations(bot.id, 'chat', ['running'])
  await runDispatch(f, first!.id, 1, { text: 'Hello, I sum up invoices.' })
  return bot.id
}

it('only the local app window can flip a permission through the local protocol', async () => {
  const botId = await created()
  const activation = await f.bots.activate({ botId, input: 'Run', clientRequestId: 'grant-command' })
  const turn = await start(f, activation.id)
  turn.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Run' })
  await finish(f, turn.payload, 'completed', { text: 'Asked.' })
  for (const ask of f.store.openAsks(botId)) await f.bots.service.answer(botId, ask.id, 'allow')
  const permissionId = f.bots.service.get(botId).permissions.find((item) => item.title === 'run commands')!.id
  const params = { botId, permissionId, enabled: false }
  for (const clientType of ['cli', 'agent', 'mcp', undefined]) {
    const caller = { connection: { ...context.connection, clientType } } as unknown as HandlerContext
    await expect(domains.dispatch(caller, 'bots.permissions.set', params)).rejects.toMatchObject({ code: 'forbidden' })
    expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
  }
  const gui = { connection: { ...context.connection, clientType: 'gui' } } as unknown as HandlerContext
  await domains.dispatch(gui, 'bots.permissions.set', params)
  expect(f.store.activeGrant(botId)!.manifest.tools).not.toContain('shell')
  await domains.dispatch(gui, 'bots.permissions.set', { ...params, enabled: true })
  expect(f.store.activeGrant(botId)!.manifest.tools).toContain('shell')
  const routed = { connection: { ...gui.connection, bridgeCaller: { node: 'phone' } } } as unknown as HandlerContext
  await expect(domains.dispatch(routed, 'bots.permissions.set', params)).rejects.toMatchObject({ code: 'forbidden' })
})

it('only the local app window answers a let-alone ask through the local protocol; its command line is refused', async () => {
  const botId = await created()
  const activation = await f.bots.activate({ botId, input: 'Ask', clientRequestId: 'alone-local' })
  const turn = await start(f, activation.id)
  turn.prepared.authority.escalate!({ permission: { ask: 'export_memory' }, reason: 'Ask' })
  await finish(f, turn.payload, 'completed', { text: 'Allow?' })
  const ask = f.store.openAsks(botId)[0]!
  f.store.run('UPDATE bot_escalations SET permission_json = ? WHERE id = ?', JSON.stringify({ ask: 'let_alone', scheduleId: 's', serverId: 'mail', tool: 'send' }), ask.id)
  const params = { botId, askId: ask.id, answer: 'allow' }
  for (const clientType of ['cli', 'agent', 'mcp', undefined]) {
    const caller = { connection: { ...context.connection, clientType } } as unknown as HandlerContext
    await expect(domains.dispatch(caller, 'bots.asks.answer', params)).rejects.toMatchObject({ code: 'forbidden' })
    expect(f.store.escalation(ask.id)?.status).toBe('open')
  }
  const routed = { connection: { ...context.connection, clientType: 'gui', bridgeCaller: { node: 'phone' } } } as unknown as HandlerContext
  await expect(domains.dispatch(routed, 'bots.asks.answer', params)).rejects.toMatchObject({ code: 'forbidden' })
  const gui = { connection: { ...context.connection, clientType: 'gui' } } as unknown as HandlerContext
  await domains.dispatch(gui, 'bots.asks.answer', { ...params, answer: 'not_now' })
  expect(f.store.escalation(ask.id)?.status).not.toBe('open')
})

describe('validation', () => {
  it('registers exactly the v2 methods', () => {
    for (const method of BOTS_PERSONAL_V2_METHODS) expect(domains.has(method)).toBe(true)
    // Added later: the app asks for them, and an older service without them is still compatible.
    for (const method of BOTS_WORK_METHODS) expect(domains.has(method)).toBe(true)
  })

  it('New bot\'s choices come without a bot, and Create bot carries a pick on every row (#673)', async () => {
    ;(f.bots.service as unknown as { options: { modelOptions?: () => Promise<BotModelOption[]> } }).options.modelOptions = async () => [OPUS_SUB, OPUS_KEY]
    // The picker's listing for the rows (none in this fixture), and one per name for an app from before rows.
    expect(await call('bots.model.choices')).toMatchObject({ models: [{ model: 'opus' }], providers: [], computer: 'this_computer' })
    // The rows: Talk on the subscription, Work on the API key at high.
    const slots = { talk: { instanceId: 'claude', model: 'opus' }, light: { instanceId: 'pi:key', model: 'opus', effort: 'high' }, medium: { instanceId: 'pi:key', model: 'opus', effort: 'high' }, hard: { instanceId: 'pi:key', model: 'opus', effort: 'high' } }
    const { bot: rows } = await call<{ bot: BotSummary }>('bots.create', { look: LOOK, description: 'Track my spending.', clientRequestId: 'c11', slots })
    // Shown as picked, without what the entry signs in with.
    const got = await call<{ slots: unknown }>('bots.model.get', { botId: rows.id })
    expect(got).toMatchObject({ model: 'opus', slots })
    expect(JSON.stringify(got)).not.toMatch(/credential|account/)
    // The next bot starts from these.
    expect(await call('bots.model.choices')).toMatchObject({ last: slots })
    // An app from before rows sends one model: on every row, on an entry that offers it.
    const { bot } = await call<{ bot: BotSummary }>('bots.create', { look: LOOK, description: 'Track my spending.', clientRequestId: 'c9', model: ' opus ' })
    expect(await call('bots.model.get', { botId: bot.id })).toMatchObject({ slots: slotsAllOn({ instanceId: 'claude', model: 'opus' }) })
    await expect(call('bots.create', { look: LOOK, description: 'Track my spending.', clientRequestId: 'c10', model: 'sonnet' })).rejects.toMatchObject({ code: 'model_unavailable' })
  })

  it('the chat\'s slash commands: setCustom, chat.clear, memory.wipe and reset go through with exact keys', async () => {
    ;(f.bots.service as unknown as { options: { modelOptions?: () => Promise<BotModelOption[]> } }).options.modelOptions = async () => [OPUS_SUB]
    const botId = await created()
    const refused: Array<[string, Record<string, unknown>, string]> = [
      ['bots.model.setCustom', { botId, name: 'docs' }, 'invalid_params'],
      ['bots.model.setCustom', { botId, name: 'docs', pick: { instanceId: 'claude', model: 'opus', credential: 'api_key' } }, 'invalid_params'],
      ['bots.model.setCustom', { botId, name: 'work', pick: OPUS_PICK }, 'invalid_params'],
      ['bots.model.setCustom', { botId, name: 'docs', pick: OPUS_PICK, extra: 1 }, 'unknown_field'],
      ['bots.memory.wipe', { botId, keep: 'everything' }, 'invalid_params'],
      ['bots.chat.clear', { botId: 'Not A Bot' }, 'invalid_params']
    ]
    for (const [method, params, code] of refused) await expect(call(method, params), `${method} ${JSON.stringify(params)}`).rejects.toMatchObject({ code })
    await call('bots.model.setCustom', { botId, name: 'Docs', pick: OPUS_PICK, description: 'Writing docs' })
    expect(await call('bots.model.get', { botId })).toMatchObject({ custom: [{ name: 'docs', pick: OPUS_PICK, description: 'Writing docs' }] })
    expect(await call('bots.chat.clear', { botId })).toEqual({})
    expect(f.bots.service.chatList(botId).messages).toEqual([])
    expect(await call('bots.memory.wipe', { botId })).toEqual({ forgotten: 0 })
    expect(await call('bots.memory.wipe', { botId, keep: 'saved' })).toEqual({ forgotten: 0 })
    expect(await call<{ bot: BotSummary }>('bots.reset', { botId })).toMatchObject({ bot: { id: botId } })
    // The slot is the owner's model choice: a reset keeps it.
    expect(f.bots.customSlots(botId).map((slot) => slot.name)).toEqual(['docs'])
  })

  it('setSlots saves only the rows given, each offered now; oneWork copies Medium work; a by-usage bot shows Pick a model (#673)', async () => {
    const options = (f.bots.service as unknown as { options: { modelOptions?: () => Promise<BotModelOption[]> } }).options
    options.modelOptions = async () => [OPUS_SUB, OPUS_KEY]
    const botId = await created()
    // A bot from before picks: every row Pick a model.
    expect(await call('bots.model.get', { botId })).toMatchObject({ model: null, slots: { talk: null, light: null, medium: null, hard: null } })
    const hard = { instanceId: 'pi:key', model: 'opus', effort: 'high' }
    await call('bots.model.setSlots', { botId, slots: { hard } })
    expect(f.bots.ownerSlots(botId)).toEqual({ talk: null, light: null, medium: null, hard })
    // The key is gone: a new pick on it is refused; one offered saves.
    options.modelOptions = async () => [OPUS_SUB]
    await expect(call('bots.model.setSlots', { botId, slots: { light: hard } })).rejects.toMatchObject({ code: 'model_unavailable' })
    await call('bots.model.setSlots', { botId, slots: { talk: { instanceId: 'claude', model: 'opus' }, medium: { instanceId: 'claude', model: 'opus' } } })
    expect(f.bots.ownerSlots(botId)).toEqual({ talk: { instanceId: 'claude', model: 'opus' }, light: null, medium: { instanceId: 'claude', model: 'opus' }, hard })
    // Closing Advanced: Medium work's pick on all work.
    await call('bots.model.setSlots', { botId, oneWork: true })
    expect(f.bots.ownerSlots(botId)).toEqual(slotsAllOn({ instanceId: 'claude', model: 'opus' }))
    // `bots.model.set` (an older app's single picker): one model on every row; never back to by usage.
    await call('bots.model.set', { botId, model: 'opus' })
    expect(f.bots.ownerSlots(botId)).toEqual(slotsAllOn({ instanceId: 'claude', model: 'opus' }))
    await expect(call('bots.model.set', { botId, model: null })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('refuses unknown keys and bad values', async () => {
    const botId = await created()
    const bad: Array<[string, Record<string, unknown>]> = [
      ['bots.personal.list', { extra: 1 }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c2', face: 'cat' }],
      ['bots.create', { look: { colour: 'teal' }, description: 'x', clientRequestId: 'c2' }],
      ['bots.create', { look: LOOK, description: '   ', clientRequestId: 'c2' }],
      ['bots.create', { look: LOOK, description: 'x'.repeat(501), clientRequestId: 'c2' }],
      ['bots.create', { look: LOOK, name: 'n'.repeat(61), description: 'x', clientRequestId: 'c2' }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'has spaces' }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', model: '  ' }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', model: null }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', model: 'm'.repeat(201) }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', slots: { talk: OPUS_PICK } }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', slots: { ...ALL_OPUS, light: null } }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', slots: { ...ALL_OPUS, talk: { model: 'opus' } } }],
      ['bots.create', { look: LOOK, description: 'x', clientRequestId: 'c3', model: 'opus', slots: ALL_OPUS }],
      ['bots.model.setSlots', { botId, slots: { images: OPUS_PICK } }],
      ['bots.model.setSlots', { botId, slots: { talk: null } }],
      ['bots.model.setSlots', { botId, slots: { talk: { ...OPUS_PICK, speed: 'fast' } } }],
      ['bots.model.setSlots', { botId, slots: { talk: { ...OPUS_PICK, credential: 'subscription' } } }],
      ['bots.model.setSlots', { botId, slots: { talk: { instanceId: 'claude', model: '' } } }],
      ['bots.model.setSlots', { botId, slots: {} }],
      ['bots.model.setSlots', { botId }],
      ['bots.model.setSlots', { botId, oneWork: false }],
      ['bots.model.setSlots', { botId, oneWork: true, slots: { talk: OPUS_PICK } }],
      ['bots.model.set', { botId, model: 'm'.repeat(201) }],
      ['bots.schedules.add', { botId, when: { kind: 'interval', minutes: 30 }, prompt: 'x', model: 'm'.repeat(201) }],
      ['bots.model.choices', { botId }],
      ['bots.get', { botId: 'Not An Id' }],
      ['bots.get', {}],
      ['bots.update', { botId }],
      ['bots.update', { botId, look: { colour: 'teal', accessory: 'cap', glow: true } }],
      ['bots.update', { botId, look: { colour: 'teal', accessory: 'cap', kind: 7 } }],
      ['bots.update', { botId, look: { colour: 'teal', accessory: 'cap', eyes: 'x'.repeat(41) } }],
      ['bots.update', { botId, look: { colour: 'teal', accessory: 'cap', eyeColour: 'x'.repeat(41) } }],
      ['bots.update', { botId, description: '   ' }],
      ['bots.update', { botId, description: 'x'.repeat(501) }],
      ['bots.update', { botId, description: 7 }],
      ['bots.chat.list', { botId, limit: 101 }],
      ['bots.chat.list', { botId, beforeSeq: 0 }],
      ['bots.chat.send', { botId, text: '  ', clientRequestId: 'm1' }],
      ['bots.chat.send', { botId, text: '  ', clientRequestId: 'm1', attachments: [] }],
      ['bots.chat.send', { botId, text: 'hi', clientRequestId: 'm1', attachments: [{ name: 'a.pdf', path: 'relative/a.pdf' }] }],
      ['bots.chat.send', { botId, text: 'hi', clientRequestId: 'm1', attachments: [{ name: 'a.pdf' }] }],
      ['bots.chat.send', { botId, text: 'hi', clientRequestId: 'm1', attachments: Array.from({ length: 11 }, (_, n) => ({ name: `${n}.txt`, path: `/home/me/${n}.txt` })) }],
      ['bots.chat.markRead', { botId, seq: -1 }],
      ['bots.asks.answer', { botId, askId: 'esc_00000000-0000-4000-8000-000000000000', answer: 'allow_bot' }],
      ['bots.asks.answer', { botId, askId: 'nope', answer: 'allow' }],
      ['bots.permissions.revoke', { botId, permissionId: '' }],
      ['bots.schedules.remove', { botId, scheduleId: 'Bad Id' }],
      ['bots.memory.list', { botId, history: 'yes' }],
      ['bots.memory.forget', { botId }],
      ['bots.memory.edit', { botId, id: 'm1' }],
      ['bots.memory.edit', { botId, id: 'm1', text: '  ' }],
      ['bots.memory.export', { botId, dir: 'relative/dir' }]
    ]
    for (const [method, params] of bad) await expect(domains.dispatch(context, method, params), `${method} ${JSON.stringify(params)}`).rejects.toMatchObject({ code: expect.stringMatching(/^(invalid_params|unknown_field)$/) })
  })

  it('accepts a message of files alone, copied into the bot\'s files folder where its grant reads them', async () => {
    const botId = await created()
    const original = join(f.base, 'Groceries', 'list.txt')
    mkdirSync(dirname(original))
    writeFileSync(original, 'milk, eggs')
    const sent = await call<{ message: BotChatMessage }>('bots.chat.send', { botId, text: '', clientRequestId: 'm1', attachments: [{ name: 'list.txt', path: original }] })
    // The send answers once the message is saved; its turn starts behind it.
    await flush()
    const copy = sent.message.attachments?.[0]?.path ?? ''
    expect(sent.message).toMatchObject({ author: 'owner', kind: 'text', text: '', attachments: [{ name: 'list.txt' }] })
    expect(dirname(dirname(copy))).toBe(join(f.bots.filesFolder(botId), 'attachments'))
    expect(readFileSync(copy, 'utf8')).toBe('milk, eggs')
    expect(f.store.activationByKey('chat:m1')?.trigger).toMatchObject({ input: `Attached files:\n- list.txt: ${copy}` })
    // The starter grant reads its files folder, so the bot opens the copy without asking; the owner's folder stays closed.
    const [chat] = f.store.laneActivations(botId, 'chat', ['running'])
    const { prepared } = await start(f, chat!.id)
    expect(prepared.authority.check({ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: copy } })).toEqual({ ok: true })
    expect(prepared.authority.check({ kind: 'builtin', tool: 'read', nativeName: 'read', args: { path: original } })).toMatchObject({ ok: false })
    // The same request again copies nothing more.
    await call('bots.chat.send', { botId, text: '', clientRequestId: 'm1', attachments: [{ name: 'list.txt', path: original }] })
    expect(readdirSync(dirname(copy))).toEqual(['list.txt'])
  })

  it('refuses a file that is gone, a folder, or one over the size limit, and copies nothing', async () => {
    const botId = await created()
    const kept = join(f.base, 'kept.txt')
    writeFileSync(kept, 'kept')
    const refusal = (path: string, name = 'x') => call('bots.chat.send', { botId, text: 'hi', clientRequestId: `r-${name}`, attachments: [{ name: 'kept.txt', path: kept }, { name, path }] })
      .then(() => null, (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }))
    expect(await refusal(join(f.base, 'gone.pdf'), 'gone.pdf')).toEqual({ code: 'bot_attachment_refused', message: 'gone.pdf is no longer there.' })
    expect(await refusal(f.base, 'Documents')).toEqual({ code: 'bot_attachment_refused', message: 'Documents is a folder. Attach the files in it instead.' })
    const big = join(f.base, 'film.mov')
    writeFileSync(big, '')
    truncateSync(big, MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
    expect(await refusal(big, 'film.mov')).toEqual({ code: 'bot_attachment_refused', message: 'film.mov is larger than 50 MB.' })
    expect(() => readdirSync(join(f.bots.filesFolder(botId), 'attachments'))).toThrow()
    expect(f.store.activationByKey('chat:r-gone.pdf')).toBeUndefined()
  })

  it('keeps the engine\'s error codes', async () => {
    await expect(call('bots.get', { botId: 'no-such-bot' })).rejects.toMatchObject({ code: 'bot_not_found' })
    const botId = await created()
    await expect(call('bots.asks.answer', { botId, askId: 'esc_00000000-0000-4000-8000-000000000000', answer: 'allow' })).rejects.toMatchObject({ code: 'ask_not_found' })
    await expect(call('bots.schedules.remove', { botId, scheduleId: 'none' })).rejects.toMatchObject({ code: 'schedule_not_found' })
    await expect(call('bots.permissions.revoke', { botId, permissionId: '{"tool":"edit"}' })).rejects.toMatchObject({ code: 'permission_not_found' })
  })
})

describe('a bot through the v2 methods', () => {
  it('create, chat, an ask, About, the menu and delete; no payload names a model', async () => {
    const botId = await created()
    removeCommands(f, botId)
    expect((await call<{ bots: BotSummary[] }>('bots.personal.list')).bots).toMatchObject([{ id: botId, name: 'Inbox Helper', state: 'idle', unread: 1 }])
    expect(await call<{ bot: BotSummary }>('bots.update', { botId, name: 'Invoice Sum', look: { colour: 'pink', accessory: 'crown' } })).toMatchObject({ bot: { name: 'Invoice Sum', look: { colour: 'pink', accessory: 'crown' } } })
    // A Mousse with heart eyes, and a picked eye colour, are kept; back to the mouse with pill eyes stores no extra fields.
    expect((await call<{ bot: BotSummary }>('bots.update', { botId, look: { colour: 'pink', accessory: 'crown', kind: 'mousse', eyes: 'heart' } })).bot.look).toEqual({ colour: 'pink', accessory: 'crown', kind: 'mousse', eyes: 'heart' })
    expect((await call<{ bot: BotSummary }>('bots.update', { botId, look: { colour: 'pink', accessory: 'crown', eyeColour: 'white' } })).bot.look).toEqual({ colour: 'pink', accessory: 'crown', eyeColour: 'white' })
    expect((await call<{ bot: BotSummary }>('bots.update', { botId, look: { colour: 'pink', accessory: 'crown', kind: 'mouse', eyes: 'pill' } })).bot.look).toEqual({ colour: 'pink', accessory: 'crown' })

    // The owner asks; the chat turn asks to run commands with `escalate`, and the card lands on its reply.
    writeFileSync(join(f.base, 'list.txt'), 'March, April')
    const sent = await call<{ message: BotChatMessage }>('bots.chat.send', { botId, text: 'Sum up my invoices', clientRequestId: 'm1', attachments: [{ name: 'list.txt', path: join(f.base, 'list.txt') }] })
    expect(sent.message).toMatchObject({ author: 'owner', kind: 'text', text: 'Sum up my invoices', attachments: [{ name: 'list.txt' }] })
    // A repeat of the request returns the same row.
    expect((await call<{ message: BotChatMessage }>('bots.chat.send', { botId, text: 'Sum up my invoices', clientRequestId: 'm1' })).message.seq).toBe(sent.message.seq)
    const [chat] = f.store.laneActivations(botId, 'chat', ['running'])
    const { payload, prepared } = await start(f, chat!.id)
    expect(prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'To add them up.' })).toContain('Asked')
    await finish(f, payload, 'completed', { text: 'I need to run a command.' })
    const listed = await call<{ messages: BotChatMessage[] }>('bots.chat.list', { botId, limit: 2 })
    expect(listed.messages).toHaveLength(2)
    const reply = listed.messages.at(-1)!
    expect(reply).toMatchObject({ author: 'bot', text: 'I need to run a command.', ask: { status: 'open', kind: 'permission', title: 'run commands' } })
    expect((await call<{ bots: BotSummary[] }>('bots.personal.list')).bots[0]).toMatchObject({ state: 'needs_you', stateText: 'Wants to run commands' })
    const older = await call<{ messages: BotChatMessage[] }>('bots.chat.list', { botId, beforeSeq: listed.messages[0]!.seq })
    expect(older.messages.map((message) => message.text)).toEqual(['Hello, I sum up invoices.'])

    const answered = await call<{ message: BotChatMessage }>('bots.asks.answer', { botId, askId: reply.ask!.askId, answer: 'allow' })
    expect(answered.message.ask).toMatchObject({ status: 'allowed' })
    // The wall continues: the next dispatch says what the owner allowed.
    expect(f.store.dispatch(chat!.id, 2)?.prompt.text).toContain('The owner allowed: run commands')
    await runDispatch(f, chat!.id, 2, { text: 'Total: 120 EUR.' })
    expect(await call('bots.chat.markRead', { botId, seq: 1_000 })).toEqual({})
    expect((await call<{ bots: BotSummary[] }>('bots.personal.list')).bots[0]).toMatchObject({ state: 'idle', unread: 0 })

    // About: what was allowed is listed and can be removed; so can a schedule.
    let detail = await call<BotDetail>('bots.get', { botId })
    expect(detail.permissions.filter((item) => !item.builtIn)).toMatchObject([{ title: 'run commands', note: expect.any(String) }])
    f.bots.addSchedule(botId, { when: { kind: 'cron', expr: '0 9 * * 1-5' }, prompt: 'Sum up new invoices.' }, 'bot')
    await f.tickSchedules(new Date(f.clock.now))
    detail = await call<BotDetail>('bots.get', { botId })
    expect(detail.runs).toMatchObject([{ label: 'every weekday · 09:00', kind: 'schedule' }])
    expect((await call<BotDetail>('bots.permissions.revoke', { botId, permissionId: detail.permissions.find((item) => !item.builtIn)!.id })).permissions.filter((item) => !item.builtIn)).toEqual([])
    expect((await call<BotDetail>('bots.schedules.remove', { botId, scheduleId: detail.runs[0]!.id })).runs).toEqual([])

    expect(await call('bots.personal.pause', { botId })).toMatchObject({ bot: { state: 'paused', stateText: 'Paused' } })
    expect(await call('bots.personal.resume', { botId })).toMatchObject({ bot: { state: 'idle' } })
    expect(await call('bots.chat.stop', { botId })).toEqual({})

    // Memory goes to the memory admin.
    expect(await call('bots.memory.list', { botId, history: true })).toEqual({ entries: [], gauge: 'core 0/2,000' })
    expect(await call('bots.memory.forget', { botId, id: 'm1' })).toEqual({ redacted: [] })
    await expect(call('bots.memory.edit', { botId, id: 'm1', text: 'Call me Sam.' })).rejects.toMatchObject({ code: 'not_found' })
    expect(await call('bots.memory.export', { botId, dir: join(f.base, 'export') })).toEqual({ files: [] })

    const deleted = await call<{ purgeAt: string }>('bots.delete', { botId })
    expect(Date.parse(deleted.purgeAt)).toBe(f.clock.now + 30 * 24 * 60 * 60_000)
    expect((await call<{ bots: BotSummary[] }>('bots.personal.list')).bots).toEqual([])
    await expect(call('bots.get', { botId })).rejects.toMatchObject({ code: 'bot_not_found' })
    await flush()
    // The check below covers the events too: chat rows and changes were emitted.
    expect(seen.some((entry) => (entry as { event?: string }).event === 'message')).toBe(true)
    expect(seen.some((entry) => (entry as { event?: string }).event === 'changed')).toBe(true)
    expectNoModel(seen)
  })

  it('a sign-in error carries the entry to sign in to, and only that', async () => {
    f.problem = { problem: 'no_provider', instanceId: 'claude:bots' }
    const { bot } = await call<{ bot: BotSummary }>('bots.create', { look: LOOK, name: 'Penny', description: 'Track my spending.', clientRequestId: 'c1' })
    await flush()
    const summary = (await call<{ bots: BotSummary[] }>('bots.personal.list')).bots[0]!
    expect(summary).toMatchObject({ id: bot.id, state: 'stuck', error: { action: { kind: 'sign_in', instanceId: 'claude:bots' } } })
    const messages = (await call<{ messages: BotChatMessage[] }>('bots.chat.list', { botId: bot.id })).messages
    expect(messages).toMatchObject([{ kind: 'error', error: { action: { kind: 'sign_in', instanceId: 'claude:bots' } } }])
    // The error row came while bots.create was still running: its event names the bot for the notification.
    expect(seen).toContainEqual({ event: 'message', payload: expect.objectContaining({ botId: bot.id, botName: 'Penny', message: expect.objectContaining({ kind: 'error' }) }) })
    // Remove the one allowed id: nothing else names a model or an instance.
    const scrub = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replaceAll('"instanceId":"claude:bots"', '"signIn":true'))
    expectNoModel(seen.map(scrub))
  })
})

describe('Bot UI wiring', () => {
  it('every v2 method is allowed through the GUI bridge and required of the daemon', async () => {
    const { PLATFORM_REQUEST_METHODS } = await import('../../src/main/ipc/registerGuiIpc')
    const { GUI_REQUIRED_METHODS } = await import('../../src/main/mms/guiDaemonCompatibility')
    for (const method of BOTS_PERSONAL_V2_METHODS) {
      expect(PLATFORM_REQUEST_METHODS.has(method)).toBe(true)
      expect(GUI_REQUIRED_METHODS).toContain(method)
    }
    // Other computers' bots: allowed, and not required, as a window lists none from a service without them.
    for (const method of BOTS_ELSEWHERE_METHODS) {
      expect(PLATFORM_REQUEST_METHODS.has(method)).toBe(true)
      expect(GUI_REQUIRED_METHODS).not.toContain(method)
    }
  })

  it('bridges a bot of another computer writing its reply to the renderer', async () => {
    const { bridgeProtocolEvent } = await import('../../src/main/mms/protocolEventBridge')
    const calls: unknown[][] = []
    const reply = { botId: 'n_laptop:b_inbox', messageId: 'm_1', role: 'assistant', text: 'Checking', added: false }
    expect(bridgeProtocolEvent({ type: 'bots.reply', data: reply } as never, ((...args: unknown[]) => { calls.push(args) }) as never, new PresentationState())).toBe(true)
    expect(calls).toEqual([['bots:reply', reply]])
  })

  it('bridges bots.changed, bots.message and bots.activity to the renderer; bots.escalation is retired', async () => {
    const { bridgeProtocolEvent } = await import('../../src/main/mms/protocolEventBridge')
    const broadcast = (..._args: unknown[]) => { calls.push(_args) }
    const calls: unknown[][] = []
    const presentation = new PresentationState()
    const message = { botId: 'bot-1', message: { seq: 1, id: 'bm_1', at: '2026-11-07T09:00:00.000Z', author: 'bot', kind: 'text', text: 'hi', chips: [] } }
    const activity = { botId: 'bot-1', activationId: 'act_1', chip: { icon: 'search', text: 'searching the web', live: true } }
    expect(bridgeProtocolEvent({ type: 'bots.changed', data: { botId: 'bot-1' } } as never, broadcast as never, presentation)).toBe(true)
    expect(bridgeProtocolEvent({ type: 'bots.message', data: message } as never, broadcast as never, presentation)).toBe(true)
    expect(bridgeProtocolEvent({ type: 'bots.activity', data: activity } as never, broadcast as never, presentation)).toBe(true)
    expect(calls).toEqual([['bots:changed', { botId: 'bot-1' }], ['bots:message', message], ['bots:activity', activity]])
    expect(bridgeProtocolEvent({ type: 'bots.escalation', data: {} } as never, broadcast as never, presentation)).toBe(false)
  })
})


it('snoozes through the optional reminder method without writing an owner message', async () => {
  const botId = await created()
  await f.bots.reconcileOnStartup()
  const first = f.store.listActivations(botId)[0]!
  const { reminderId } = f.bots.addReminder(botId, first.id, { dueAt: new Date(f.clock.now).toISOString(), text: 'Tea' })
  await f.bots.deliverDueReminders()
  const before = f.store.listActivations(botId).length
  const messageId = `bm_${reminderId}`
  const message = await call<BotChatMessage>('bots.reminders.snooze', { botId, messageId, choice: '10m' })
  expect(message.reminder?.snoozedUntil).toBe(new Date(f.clock.now + 600_000).toISOString())
  expect(f.store.listActivations(botId)).toHaveLength(before)
  await expect(call('bots.reminders.snooze', { botId, messageId, choice: '10m' })).rejects.toMatchObject({ code: 'reminder_snoozed' })
  await expect(call('bots.reminders.snooze', { botId, messageId, choice: 'bad' })).rejects.toMatchObject({ code: 'invalid_params' })
})

it('refuses a stale snooze after Clear chat without making a reminder', async () => {
  const botId = await created()
  await f.bots.reconcileOnStartup()
  const turn = f.store.listActivations(botId)[0]!
  const { reminderId } = f.bots.addReminder(botId, turn.id, { dueAt: new Date(f.clock.now).toISOString(), text: 'Tea' })
  await f.bots.deliverDueReminders()
  await call('bots.chat.clear', { botId })
  await expect(call('bots.reminders.snooze', { botId, messageId: `bm_${reminderId}`, choice: '10m' })).rejects.toMatchObject({
    code: 'reminder_not_found', message: 'This message has no reminder to snooze.'
  })
  expect(f.store.waitingReminders(botId)).toEqual([])
})

it('only the local app window saves a bot\'s face picture; the Bots list then carries the key it was drawn from', async () => {
  const botId = await created()
  const listed = async () => (await call<{ bots: BotSummary[] }>('bots.personal.list')).bots.find((bot) => bot.id === botId)!
  expect((await listed()).facePicture).toEqual({})
  // A 1 px PNG.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
  const params = { botId, key: 'v1|blue|headphones', png }
  for (const clientType of ['cli', 'agent', 'mcp', undefined]) {
    const caller = { connection: { ...context.connection, clientType } } as unknown as HandlerContext
    await expect(domains.dispatch(caller, 'bots.facePicture.save', params)).rejects.toMatchObject({ code: 'forbidden' })
  }
  const gui = { connection: { ...context.connection, clientType: 'gui' } } as unknown as HandlerContext
  const routed = { connection: { ...gui.connection, bridgeCaller: { node: 'phone' } } } as unknown as HandlerContext
  await expect(domains.dispatch(routed, 'bots.facePicture.save', params)).rejects.toMatchObject({ code: 'forbidden' })
  for (const bad of [{ key: '' }, { key: 'x\n' }, { png: Buffer.from('not a png').toString('base64') }, { png: 'not base64!' }, { extra: 1 }]) {
    await expect(domains.dispatch(gui, 'bots.facePicture.save', { ...params, ...bad })).rejects.toMatchObject({ code: expect.stringMatching(/invalid_params|unknown_field/) })
  }
  expect((await listed()).facePicture).toEqual({})
  const { path } = await domains.dispatch(gui, 'bots.facePicture.save', params) as { path: string }
  expect(path.endsWith('face.png')).toBe(true)
  expect(faceKeyOf(readFileSync(path))).toBe('v1|blue|headphones')
  expect((await listed()).facePicture).toEqual({ key: 'v1|blue|headphones' })
})
