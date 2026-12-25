/**
 * Who sees a personal bot from another device (`docs/bots.md`, A private bot). The claim: whoever has Full sees every
 * bot but a private one, which to them does not exist; and only this computer's own window or command line, or somebody
 * with Full, makes one private.
 */
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NetError, newId } from '../../../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../../../src/mms/net/contracts'
import {
  REMOTE_BOT_METHODS,
  remoteBotMethods,
  validateRemoteBotParams,
  type RemoteBotMethod
} from '../../../../src/mms/bridge/remote/RemoteBots'
import { createBotReach } from '../../../../src/mms/bridge/remote/botReach'
import { BotStaging } from '../../../../src/mms/bridge/remote/botStaging'
import type { ListsServices } from '../../../../src/mms/bridge/live/lists'
import { BOT_OFFERS_FILE, BotPrivacyStore, BotSwitchStore } from '../../../../src/mms/bots/definitions/BotSwitchStore'
import { registerPersonalBotMethods } from '../../../../src/mms/bots/registerMethods'
import { NOT_DELIVERED_TEXT } from '../../../../src/mms/bots/chat/BotChatService'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import { classifyRoutedMethod } from '../../../../src/shared/bridge/routed'
import { BRIDGE_REMOTE_METHODS } from '../../../../src/mms/bridge/remote/capabilities'
import { BOT_METHODS } from '../../../../src/shared/bots/personal/methodTable'
import type { BotReachPort } from '../../../../src/mms/protocol/botReachPort'
import { readLists } from '../live/readSource'
import { botFixture, chatOf, createBot, type BotFixture } from '../../../bots/botFixture'

const PHONE = newId('node')
const LAPTOP = newId('node')
const ASK = 'esc_00000000-0000-0000-0000-000000000000'
const REM = 'rem_00000000-0000-0000-0000-000000000000'
const WORK = 'act_00000000-0000-0000-0000-000000000000'
const as = (node: string) => ({ caller: { node, user: 'usr_x' }, signal: new AbortController().signal }) as unknown as RpcContext

/** The params a device sends for each method that names a bot, for `botId`. */
type Named = Exclude<RemoteBotMethod, 'bots.create' | 'bots.model.choices' | 'bots.transfer.import'>
function paramsFor(botId: string): Record<Named, Record<string, unknown>> {
  return {
    'bots.get': { botId },
    'bots.chat.list': { botId },
    'bots.chat.attachment': { botId, messageId: 'm1', index: 0 },
    'bots.chat.file': { botId, path: 'a.png' },
    'bots.files.list': { botId },
    'bots.stage': { botId, clientRequestId: `stage-${botId}`, offset: 0, dataB64: 'aGk=', name: 'a.png', size: 2 },
    'bots.send.open': { botId, send: `snd_${'1'.repeat(32)}`, items: [{ size: 2, blob: `blb_${'1'.repeat(64)}` }] },
    'bots.applets.get': { botId, messageId: 'm1', appletId: 'a1', revisionId: 'r1' },
    'bots.applets.state.get': { botId, messageId: 'm1', appletId: 'a1', revisionId: 'r1' },
    'bots.applets.state.save': { botId, messageId: 'm1', appletId: 'a1', revisionId: 'r1', state: { n: 1 } },
    'bots.memory.list': { botId },
    'bots.chat.send': { botId, text: 'Hi', clientRequestId: `send-${botId}` },
    'bots.botMessage.send': { botId, from: { botId: 'bot-0123456789ac', name: 'Loki', chain: 1 }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000000' },
    'bots.botMessage.news': { botId, from: { botId: 'bot-0123456789ac', name: 'Loki' }, messageId: '00000000-0000-4000-8000-000000000000', clientRequestId: '00000000-0000-4000-8000-000000000002', state: 'done', text: 'Done.' },
    'bots.botMessage.outbox': { botId },
    'bots.botMessage.outboxOutcome': { botId, id: '00000000-0000-4000-8000-000000000000', state: 'delivered', clientRequestId: '00000000-0000-4000-8000-000000000003' },
    'bots.botMessage.carry': { botId, kind: 'tag', from: { route: '00000000-0000-4000-8000-000000000005', name: 'Loki' }, text: '@Alpha hi', clientRequestId: '00000000-0000-4000-8000-000000000004' },
    'bots.threadMessage.send': { botId, thread: { id: 'thread-1', title: 'Desk' }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000001' },
    'bots.chat.stop': { botId },
    'bots.work.stop': { botId, workId: WORK },
    'bots.chat.markRead': { botId, seq: 1 },
    'bots.chat.typing': { botId },
    'bots.chat.heard': { botId, parts: [{ missed: 'Never voiced.' }] },
    'bots.chat.voiceAnswer': { botId, askId: 'ask-1', values: { speed: 1, processingCues: true, endOfTurnMs: 800 } },
    'bots.asks.answer': { botId, askId: ASK, answer: 'allow' },
    'bots.actions.answer': { botId, actionId: 'action-1', digest: 'digest-1', answer: 'not_now' },
    'bots.questions.answer': { botId, questionId: 'q_00000000-0000-0000-0000-000000000000', choice: 'Yes', clientRequestId: 'r-q' },
    'bots.questions.skip': { botId, questionId: 'q_00000000-0000-0000-0000-000000000000' },
    'bots.chainHold.answer': { botId, holdId: 'bhold_1', answer: 'stop', window: 'person' },
    'bots.secrets.share': { botId, fields: [{ name: 'API_KEY' }], values: ['synthetic-value'], expiry: '1d', window: 'person' },
    'bots.secrets.list': { botId, window: 'person' },
    'bots.secrets.revoke': { botId, shareId: 'share-1', window: 'person' },
    'bots.secrets.requests.list': { botId, window: 'person' },
    'bots.secrets.requests.answer': { botId, requestId: 'req-1', value: 'synthetic-value', keep: 'day', window: 'person' },
    'bots.secrets.requests.useSaved': { botId, requestId: 'req-1', window: 'person' },
    'bots.secrets.requests.decline': { botId, requestId: 'req-1', window: 'person' },
    'bots.personal.pause': { botId },
    'bots.personal.resume': { botId },
    'bots.update': { botId, name: 'Pip' },
    'bots.reminders.snooze': { botId, messageId: 'm1', choice: '10m' },
    'bots.chat.react': { botId, messageId: 'm1', emoji: '👍' },
    'bots.settings.undo': { botId, messageId: 'm1', window: 'person' },
    'bots.chat.webPicture': { botId, messageId: 'm1', src: 'https://example.com/a.png' },
    'bots.reminders.cancel': { botId, reminderId: REM },
    'bots.reminders.restore': { botId, reminderId: REM },
    'bots.schedules.add': { botId, when: { kind: 'interval', minutes: 60 }, prompt: 'Check the inbox.' },
    'bots.schedules.remove': { botId, scheduleId: 'daily' },
    'bots.schedules.setPaused': { botId, scheduleId: 'daily', paused: true },
    'bots.permissions.set': { botId, permissionId: 'p1', enabled: false },
    'bots.permissions.revoke': { botId, permissionId: 'p1' },
    'bots.memory.forget': { botId, id: 'm1' },
    'bots.memory.edit': { botId, id: 'm1', text: 'Call me Sam.' },
    'bots.memory.export': { botId, dir: tmpdir() },
    'bots.delete': { botId },
    'bots.model.get': { botId },
    'bots.model.setSlots': { botId, slots: { work: null } },
    'bots.model.setImage': { botId, pick: null },
    'bots.model.setCustom': { botId, name: 'research', pick: null },
    'bots.chat.clear': { botId },
    'bots.memory.wipe': { botId },
    'bots.reset': { botId },
    'bots.systemInstructions.get': { botId, window: 'person' },
    'bots.systemInstructions.set': { botId, text: 'My own rules.', window: 'person' },
    'bots.sandbox.get': { botId },
    'bots.sandbox.set': { botId, sandbox: 'on', window: 'person' },
    'bots.sandbox.install': { botId, entry: 'claude', window: 'person' },
    'bots.sandbox.launch': { botId, launchId: 'rem_1', answer: 'allow_once', expectedRevision: 1, window: 'person' },
    'bots.sandbox.forward': { botId, change: { close: 'fw1' }, expectedRevision: 1, window: 'person' },
    'bots.private.set': { botId, private: false },
    'bots.offers.outcome': { botId, offerId: '0d6b3b62-8a5b-4b0c-9f1e-2f6c1d1a7b10', state: 'delivered' },
    'bots.browser.get': { botId },
    'bots.browser.hold': { botId, viewId: 'v1', request: { op: 'take' } },
    'bots.browser.send': { botId, viewId: 'v1', holdId: 'hold_1', inputs: [{ seq: 1, skip: true }] },
    'bots.browser.tab': { botId, viewId: 'v1', request: { op: 'show', tabId: 'a' } },
    'bots.browser.resume': { botId, viewId: 'v1', holdId: 'hold_1', requestId: 'ask_1' },
    'bots.transfer.prepare': { botId, transferId: 'trf_12345678' },
    'bots.transfer.read': { botId, transferId: 'trf_12345678', kind: 'bundle', offset: 0 },
    'bots.transfer.finalize': { botId, transferId: 'trf_12345678', action: 'abort' },
    'bots.fileAccess.get': { botId },
    'bots.fileAccess.set': { botId, change: { remove: 'wholeComputer' }, expectedRevision: 0, window: 'person' }
  }
}
const NAMED = Object.keys(REMOTE_BOT_METHODS).filter((name) => name !== 'bots.create' && name !== 'bots.model.choices' && name !== 'bots.transfer.import') as Named[]

/** What a call answers, as the dispatcher runs it for a new execution: validate, authorize, authorizeNew, handle. */
async function outcome(methods: RpcMethod[], name: RemoteBotMethod, params: unknown, context: RpcContext): Promise<{ ok: true } | { code: string; message?: string; details?: unknown }> {
  const method = methods.find((entry) => entry.method === name)!
  try {
    const valid = method.validate ? method.validate(params) : params
    method.authorize?.(valid, context)
    await method.authorizeNew?.(valid, context)
    await method.handle(valid, context)
    return { ok: true }
  } catch (error) {
    expect(error).toBeInstanceOf(NetError)
    const refused = error as NetError
    return { code: refused.code, message: refused.message, details: refused.details }
  }
}

/**
 * A reach over a real store, with each device's bot level and the devices on the account set by the test: Full (so no
 * row is refused for its level here; the levels have their own tests) or Off.
 */
function reachOver(store: BotPrivacyStore, devices = [PHONE, LAPTOP]) {
  const off = new Set<string>()
  const changes = new Set<() => void>()
  const reach = createBotReach({
    privacy: store,
    level: (node) => (off.has(node) ? 'off' : 'full'),
    devices: () => devices,
    changes: [(listener) => store.onChange(listener), (listener) => { changes.add(listener); return () => changes.delete(listener) }]
  })
  return {
    reach: reach as BotReachPort,
    switchOff: (node: string) => { off.add(node); for (const listener of changes) listener() },
    /** A device connected or went: nothing of who reaches what. */
    connectionMoved: () => { for (const listener of changes) listener() },
    devices
  }
}

let dir: string
let f: BotFixture
let store: BotPrivacyStore
let offers: BotSwitchStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bot-device-access-'))
  store = new BotPrivacyStore(dir)
  offers = new BotSwitchStore(dir, BOT_OFFERS_FILE)
  f = botFixture({ privacy: store, offerAccess: offers })
})
afterEach(() => {
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('a bot the device may not reach answers as a bot that is not there', () => {
  it('for every method a device may call: the same code, words and details, before the call is admitted and as it runs', async () => {
    const shown = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const hidden = (await createBot(f, { name: 'Server keeper', reply: 'Ready.' })).botId
    const missing = 'bot-ffffffffffff'
    store.set(hidden, true)
    const { reach } = reachOver(store)
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach, deviceLimit: () => 'full' })
    for (const name of NAMED) {
      const method = methods.find((entry) => entry.method === name)!
      // The bot it reaches is admitted (what the call then finds is its own business).
      expect(() => method.authorize!(method.validate!(paramsFor(shown)[name]), as(PHONE)), name).not.toThrow()
      const fromHidden = await outcome(methods, name, paramsFor(hidden)[name], as(PHONE))
      const fromMissing = await outcome(methods, name, paramsFor(missing)[name], as(PHONE))
      expect(fromHidden, name).toEqual(fromMissing)
      expect(fromHidden, name).toMatchObject({ code: 'stream_unknown' })
      // A call admitted just before the bot was made private gets nothing either.
      const late = await method.handle(paramsFor(hidden)[name], as(PHONE)).then(() => 'ran', (error: NetError) => error.code)
      expect(late, name).toBe('stream_unknown')
    }
    // Nothing the hidden bot holds changed: no message from the phone reached its chat.
    expect(chatOf(f, hidden).some((message) => message.author === 'owner' && message.text === 'Hi')).toBe(false)
  })

  it('a device may not reach a private bot through the ids of one it sees', async () => {
    const mine = (await createBot(f, { name: 'Notes', reply: 'Hi.' })).botId
    const theirs = (await createBot(f, { name: 'Server keeper', reply: 'Ready.' })).botId
    store.set(theirs, true)
    const { reach } = reachOver(store)
    const staging = new BotStaging({ folder: join(dir, 'staging') })
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach, deviceLimit: () => 'full', staging })
    // An ask, reminder or message of one bot is looked for in the bot the call names, which the device must reach.
    const message = chatOf(f, theirs)[0]!
    expect(await outcome(methods, 'bots.chat.attachment', { botId: theirs, messageId: message.id, index: 0 }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(await outcome(methods, 'bots.chat.attachment', { botId: mine, messageId: message.id, index: 0 }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    // A picture from the web is looked for in a message of the bot the call names: another bot's message hands nothing over.
    expect(await outcome(methods, 'bots.chat.webPicture', { botId: mine, messageId: message.id, src: 'https://example.com/a.png' }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    // A file is looked for in the folder of the bot the call names, which the device must reach.
    const folder = f.bots.service.filesFolderOf(theirs)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'secret.txt'), 'kept')
    expect(await outcome(methods, 'bots.chat.file', { botId: theirs, path: 'secret.txt' }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(await outcome(methods, 'bots.chat.file', { botId: mine, path: 'secret.txt' }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    // Its folder is not listed either, by its own id or by a place from the bot the device reaches.
    expect(await outcome(methods, 'bots.files.list', { botId: theirs }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(await outcome(methods, 'bots.files.list', { botId: mine, path: 'secret.txt' }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(await outcome(methods, 'bots.files.list', { botId: mine }, as(PHONE))).toEqual({ ok: true })
    // A file staged for the bot it reaches goes to that bot only.
    const { stage } = (await methods.find((entry) => entry.method === 'bots.stage')!.handle(
      { botId: mine, clientRequestId: 'st-1', offset: 0, dataB64: Buffer.from('hi').toString('base64'), name: 'a.txt', size: 2 }, as(PHONE)
    )) as { stage: string }
    expect(await outcome(methods, 'bots.chat.send', { botId: theirs, text: 'Hi', clientRequestId: 'c-1', staged: [stage] }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(await outcome(methods, 'bots.stage', { botId: theirs, clientRequestId: 'st-2', offset: 2, dataB64: 'aGk=', stage }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(chatOf(f, theirs).some((message) => message.author === 'owner')).toBe(false)
  })
})

it('says who reaches what changed when it did, and not each time a device connects or goes', () => {
  const { reach, switchOff, connectionMoved, devices } = reachOver(store, [PHONE])
  const told = vi.fn()
  reach.onChange(told)
  connectionMoved()
  told.mockClear()
  for (let n = 0; n < 5; n++) connectionMoved()
  expect(told).not.toHaveBeenCalled()
  store.set('b1', true)
  expect(told).toHaveBeenCalledTimes(1)
  switchOff(PHONE)
  expect(told).toHaveBeenCalledTimes(2)
  devices.push(LAPTOP)
  connectionMoved()
  expect(told).toHaveBeenCalledTimes(3)
})

describe('lists', () => {
  it('carry every bot but a private one to whoever has Full, and none to anybody else', async () => {
    const shown = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const later = (await createBot(f, { name: 'Server keeper', reply: 'Ready.' })).botId
    store.set((await createBot(f, { name: 'Diary', reply: 'Hi.' })).botId, true)
    const { reach, switchOff } = reachOver(store)
    switchOff(LAPTOP)
    // Bots made in the same instant list in either order.
    const ids = (reader: string) => readLists(listsServices(f, reach), reader).bots.map((bot) => bot.id).sort()
    expect(ids(PHONE)).toEqual([shown, later].sort())
    expect(ids(LAPTOP)).toEqual([])
  })
})

describe('what is already under way', () => {
  it('a queued message from a device that lost the bot is not delivered; running work carries on', async () => {
    const botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const { reach } = reachOver(store)
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach, deviceLimit: () => 'accept_edits' })
    // The owner's own message is running; the phone's waits behind it.
    await f.bots.service.chatSend({ botId, text: 'Sort my notes', clientRequestId: 'desk-1' })
    const running = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(await outcome(methods, 'bots.chat.send', { botId, text: 'And my photos', clientRequestId: 'phone-1' }, as(PHONE))).toEqual({ ok: true })
    const queued = f.store.laneActivations(botId, 'chat', ['queued'])
    expect(queued).toHaveLength(1)
    store.set(botId, true)
    expect(await f.bots.service.withdrawQueued((id, node) => !reach.canReach(id, node))).toBe(1)
    expect(f.store.activation(queued[0]!.id)!.status).toBe('cancelled')
    expect(f.store.activation(running.id)!.status).toBe('running')
    expect(chatOf(f, botId).at(-1)).toMatchObject({ author: 'bot', text: NOT_DELIVERED_TEXT })
    // Once is enough: nothing else is withdrawn the next time.
    expect(await f.bots.service.withdrawQueued((id, node) => !reach.canReach(id, node))).toBe(0)
  })
})

describe('who changes it', () => {
  it('whoever has Full makes a bot private from their own device, and finds it no more; takes offered messages is this computer\'s alone', async () => {
    expect(BOT_METHODS['bots.private.set'].level).toBe('full')
    expect(classifyRoutedMethod('bots.private.set')).toMatchObject({ kind: 'local' })
    expect(Object.keys(BRIDGE_REMOTE_METHODS)).not.toContain('bots.private.set')
    expect(BOT_METHODS['bots.offers.set'].level).toBe('local')
    expect(Object.keys(REMOTE_BOT_METHODS)).not.toContain('bots.offers.set')
    // No other call carries it.
    expect(() => validateRemoteBotParams('bots.update', { botId: 'bot-0123456789ab', name: 'Pip', private: true })).toThrow(NetError)
    expect(() => validateRemoteBotParams('bots.create', { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy', clientRequestId: 'c1', private: true })).toThrow(NetError)
    expect(() => validateRemoteBotParams('bots.private.set', { botId: 'bot-0123456789ab', private: 'yes' })).toThrow(NetError)

    const botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const { reach } = reachOver(store)
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach })
    expect(await outcome(methods, 'bots.private.set', { botId, private: true }, as(PHONE))).toEqual({ ok: true })
    // It takes no offered messages either.
    expect([store.private(botId), offers.open(botId)]).toEqual([true, false])
    expect(await outcome(methods, 'bots.private.set', { botId, private: false }, as(PHONE))).toMatchObject({ code: 'stream_unknown' })
    expect(store.private(botId)).toBe(true)
  })

  it('here, this computer\'s window or command line alone: a call through Bridge or any other client is refused', async () => {
    const botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const domains = new DomainHandlerRegistry()
    registerPersonalBotMethods(domains, () => f.bots.service)
    const entries = (domains as unknown as { entries: Map<string, { validate(p: unknown): unknown; handle(c: unknown, p: unknown, b: unknown): Promise<unknown> }> }).entries
    const call = (method: string, params: Record<string, unknown>, clientType?: string, bridgeCaller?: object) => {
      const entry = entries.get(method)!
      const connection = clientType && { id: 'c', capabilities: new Set(), clientType, ...(bridgeCaller ? { bridgeCaller } : {}) }
      return entry.handle({ connection }, entry.validate({ botId, ...params }), { profileId: 'p', epoch: 1 })
    }
    for (const [method, params] of [['bots.private.set', { private: true }], ['bots.offers.set', { open: false }]] as const) {
      await expect(call(method, params, 'bridge', { node: PHONE, user: 'usr_x', maxPermissionMode: 'full' })).rejects.toMatchObject({ code: 'forbidden' })
      for (const other of ['unknown', 'test', undefined]) await expect(call(method, params, other)).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect([store.private(botId), offers.open(botId)]).toEqual([false, true])
    expect(() => entries.get('bots.private.set')!.validate({ botId, private: 'yes' })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    await expect(call('bots.private.set', { private: true }, 'gui')).resolves.toMatchObject({ bot: { id: botId, private: true } })
    expect(offers.open(botId)).toBe(false)
    // Shown again, it still takes no offered messages: that has its own switch.
    const shown = (await call('bots.private.set', { private: false }, 'cli')) as { bot: object }
    expect(shown.bot).not.toHaveProperty('private')
    expect(offers.open(botId)).toBe(false)
    await expect(call('bots.offers.set', { open: true }, 'gui')).resolves.toMatchObject({ offers: true })
  })

  it('a new bot isn\'t private, whoever makes it, also where what is stored can\'t be read; every other bot then is', async () => {
    const before = (await createBot(f, { name: 'Diary', reply: 'Hi.' })).botId
    writeFileSync(store.path, '{ nope')
    const { reach } = reachOver(store)
    expect(reach.canReach(before, PHONE)).toBe(false)
    const create = remoteBotMethods({ bots: () => f.bots.service, reach }).find((entry) => entry.method === 'bots.create')!
    const made = (await create.handle(create.validate!({ look: { colour: 'teal', accessory: 'cap' }, name: 'Notes', description: 'Tidy my notes', clientRequestId: 'phone-c1' }), as(PHONE))) as { bot: { id: string } }
    expect([made.bot.id, before].map((botId) => reach.canReach(botId, LAPTOP))).toEqual([true, false])
  })
})

function listsServices(fixture: BotFixture, botReach: BotReachPort): ListsServices {
  return {
    threads: Object.assign(new EventEmitter(), { listAllThreads: () => [] }),
    projects: { listProjects: () => [] },
    orchestrator: Object.assign(new EventEmitter(), { getTurnState: () => undefined }),
    threadRuntimes: Object.assign(new EventEmitter(), { knownActivity: () => undefined }),
    questions: new EventEmitter(),
    events: new EventEmitter(),
    personalBots: fixture.bots,
    botReach
  } as unknown as ListsServices
}

it.each(['send', 'not_now'] as const)('held-action %s rechecks real bot Reach and its saved-result scope before reaching the backend', async answer => {
  const { botId } = await createBot(f, { reply: 'Ready.' })
  const { reach, switchOff } = reachOver(store)
  const card = { seq: 500, id: 'bm_action_one', at: '2026-11-07T09:00:00.000Z', author: 'bot' as const, kind: 'notice' as const, text: 'Mail review', chips: [], action: {
    actionId: 'action-one', digest: 'shown', title: 'Send email', serverName: 'Mail', args: { to: 'one@example.test' }, hasHiddenValues: false, hiddenPaths: [], status: 'open' as const
  } }
  // The backend is scripted: this case proves the bridge's authorization boundary, not execution of an email.
  vi.spyOn(f.bots.service, 'actionMessage').mockReturnValue(card)
  const admission = vi.spyOn(f.bots.service, 'actionCheck').mockImplementation(() => {})
  const backend = vi.spyOn(f.bots.service, 'answerAction').mockResolvedValue({ status: answer === 'send' ? 'done' : 'declined' })
  const methods = remoteBotMethods({ bots: () => f.bots.service, reach, deviceLimit: () => 'accept_edits' })
  const params = { botId, actionId: 'action-one', digest: 'shown', answer }
  const context = { ...as(PHONE), execution: 'execution-action-one' } as RpcContext
  expect(await outcome(methods, 'bots.actions.answer', params, context)).toEqual({ ok: true })
  // With the device that answered and its limit here, which the result turn is held to.
  expect(backend).toHaveBeenCalledExactlyOnceWith({ ...params, from: { limit: 'accept_edits', node: PHONE } })
  expect(admission).toHaveBeenCalledExactlyOnceWith(params)
  const method = methods.find(method => method.method === 'bots.actions.answer')!
  store.set(botId, true)
  expect(await outcome(methods, 'bots.actions.answer', params, context)).toMatchObject({ code: 'stream_unknown' })
  expect(() => method.authorizeResult!('execution-action-one', context.caller)).toThrow(NetError)
  // Taking Reach away after admission is checked in the real handler too.
  await expect(method.handle(params, context)).rejects.toMatchObject({ code: 'stream_unknown' })
  store.set(botId, false)
  switchOff(PHONE)
  expect(await outcome(methods, 'bots.actions.answer', params, context)).toMatchObject({ code: 'stream_unknown' })
  expect(backend).toHaveBeenCalledTimes(1)
})
