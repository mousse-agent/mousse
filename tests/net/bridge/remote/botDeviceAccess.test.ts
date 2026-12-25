/**
 * Which of the owner's devices reach a personal bot (`docs/bots.md`, Two layers). The claim: to a device that is left
 * out, the bot does not exist; a device whose switch is off reaches no bot; only this computer's own window, or a
 * device with Full bot access through its own rows, changes either; a new bot reaches only its own computer (and its maker); a device linked later reaches only the bots on every device; and the
 * update's one-time snapshot narrows or widens nothing.
 */
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import { createBotReach, keepMakerInReach } from '../../../../src/mms/bridge/remote/botReach'
import { BotStaging } from '../../../../src/mms/bridge/remote/botStaging'
import type { ListsServices } from '../../../../src/mms/bridge/live/lists'
import { BotDeviceAccessStore, BOT_DEVICE_ACCESS_FILE } from '../../../../src/mms/bots/definitions/BotDeviceAccessStore'
import { registerBotDeviceMethods, type BotDevicesSource, type BotsForDeviceSource } from '../../../../src/mms/bots/deviceMethods'
import { NOT_DELIVERED_TEXT } from '../../../../src/mms/bots/chat/BotChatService'
import { DomainHandlerRegistry } from '../../../../src/mms/protocol/domainRegistry'
import { classifyRoutedMethod } from '../../../../src/shared/bridge/routed'
import { BRIDGE_REMOTE_METHODS } from '../../../../src/mms/bridge/remote/capabilities'
import { NET_LOCAL_METHODS } from '../../../../src/shared/net/local'
import { BOTS_FOR_DEVICE_METHODS, BOT_DEVICE_METHODS, type BotDeviceAccess } from '../../../../src/shared/bots/personal/deviceAccess'
import { BOT_METHODS } from '../../../../src/shared/bots/personal/methodTable'
import type { BotReachPort } from '../../../../src/mms/protocol/botReachPort'
import { readLists } from '../live/readSource'
import { botFixture, chatOf, createBot, type BotFixture } from '../../../bots/botFixture'

/** The disk under the store: while `full`, no new file can be written, as on a full disk; `plain`, it has no second names. */
const disk = vi.hoisted(() => ({ full: false, plain: false }))
vi.mock('node:fs', async (original) => {
  const real = await original<typeof import('node:fs')>()
  return {
    ...real,
    linkSync: (...args: Parameters<typeof real.linkSync>) => {
      if (disk.plain) throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
      return real.linkSync(...args)
    }
  }
})
vi.mock('../../../../src/mms/data/AtomicFs', async (original) => {
  const real = await original<typeof import('../../../../src/mms/data/AtomicFs')>()
  return {
    ...real,
    atomicWriteJsonSync: (...args: Parameters<typeof real.atomicWriteJsonSync>) => {
      if (disk.full) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      real.atomicWriteJsonSync(...args)
    }
  }
})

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
    'bots.devices.get': { botId },
    'bots.devices.set': { botId, access: { mode: 'this_computer' } },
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
function reachOver(store: BotDeviceAccessStore, devices = [PHONE, LAPTOP]) {
  const off = new Set<string>()
  const changes = new Set<() => void>()
  const reach = createBotReach({
    access: (botId) => store.get(botId).access,
    choices: () => store.choices(),
    level: (node) => (off.has(node) ? 'off' : 'full'),
    devices: () => devices,
    owned: () => ({ devices, complete: true }),
    changes: [(listener) => store.onChange(listener), (listener) => { changes.add(listener); return () => changes.delete(listener) }]
  })
  return {
    reach: { ...reach, devices: async () => [] } as BotReachPort,
    switchOff: (node: string) => { off.add(node); for (const listener of changes) listener() },
    /** A device connected or went: nothing of who reaches what. */
    connectionMoved: () => { for (const listener of changes) listener() },
    devices
  }
}

let dir: string
let f: BotFixture
let store: BotDeviceAccessStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bot-device-access-'))
  store = new BotDeviceAccessStore(dir)
  // A profile past the one-time snapshot, as every start after this update is.
  store.snapshot([], [])
  f = botFixture({ deviceAccess: store })
})
/** The owner turns both devices on for these bots (About → Devices). */
const onBoth = (...botIds: string[]) => { for (const botId of botIds) store.set(botId, { mode: 'chosen', nodes: [PHONE, LAPTOP] }) }
afterEach(() => {
  f.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('a bot the device may not reach answers as a bot that is not there', () => {
  it('for every method a device may call: the same code, words and details, before the call is admitted and as it runs', async () => {
    const shown = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const hidden = (await createBot(f, { name: 'Server keeper', reply: 'Ready.' })).botId
    const missing = 'bot-ffffffffffff'
    onBoth(shown)
    store.set(hidden, { mode: 'chosen', nodes: [LAPTOP] })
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
      // A call admitted just before the device was taken off the bot gets nothing either.
      const late = await method.handle(paramsFor(hidden)[name], as(PHONE)).then(() => 'ran', (error: NetError) => error.code)
      expect(late, name).toBe('stream_unknown')
      // The device on its list reaches it.
      expect(() => method.authorize!(method.validate!(paramsFor(hidden)[name]), as(LAPTOP)), name).not.toThrow()
    }
    // Nothing the hidden bot holds changed: no message from the phone reached its chat.
    expect(chatOf(f, hidden).some((message) => message.author === 'owner' && message.text === 'Hi')).toBe(false)
  })

  it('a device on a bot\'s list may not reach another bot through the first one\'s ids', async () => {
    const mine = (await createBot(f, { name: 'Notes', reply: 'Hi.' })).botId
    const theirs = (await createBot(f, { name: 'Server keeper', reply: 'Ready.' })).botId
    store.set(mine, { mode: 'chosen', nodes: [PHONE] })
    store.set(theirs, { mode: 'this_computer' })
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
  store.set('b1', { mode: 'chosen', nodes: [PHONE] })
  expect(told).toHaveBeenCalledTimes(1)
  switchOff(PHONE)
  expect(told).toHaveBeenCalledTimes(2)
  devices.push(LAPTOP)
  connectionMoved()
  expect(told).toHaveBeenCalledTimes(3)
})

describe('lists', () => {
  it('each device\'s lists carry the bots it reaches, and no others', async () => {
    const everyone = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const laptopOnly = (await createBot(f, { name: 'Server keeper', reply: 'Ready.' })).botId
    await createBot(f, { name: 'Diary', reply: 'Hi.' })
    onBoth(everyone)
    store.set(laptopOnly, { mode: 'chosen', nodes: [LAPTOP] })
    const { reach } = reachOver(store)
    // Bots made in the same instant list in either order.
    const ids = (reader: string) => readLists(listsServices(f, reach), reader).bots.map((bot) => bot.id).sort()
    expect(ids(PHONE)).toEqual([everyone])
    expect(ids(LAPTOP)).toEqual([everyone, laptopOnly].sort())
  })
})

describe('what is already under way', () => {
  it('a queued message from a device that lost the bot is not delivered; running work carries on', async () => {
    const botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    onBoth(botId)
    const { reach } = reachOver(store)
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach, deviceLimit: () => 'accept_edits' })
    // The owner's own message is running; the phone's waits behind it.
    await f.bots.service.chatSend({ botId, text: 'Sort my notes', clientRequestId: 'desk-1' })
    const running = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    expect(await outcome(methods, 'bots.chat.send', { botId, text: 'And my photos', clientRequestId: 'phone-1' }, as(PHONE))).toEqual({ ok: true })
    const queued = f.store.laneActivations(botId, 'chat', ['queued'])
    expect(queued).toHaveLength(1)
    store.set(botId, { mode: 'this_computer' })
    expect(await f.bots.service.withdrawQueued((id, node) => !reach.canReach(id, node))).toBe(1)
    expect(f.store.activation(queued[0]!.id)!.status).toBe('cancelled')
    expect(f.store.activation(running.id)!.status).toBe('running')
    expect(chatOf(f, botId).at(-1)).toMatchObject({ author: 'bot', text: NOT_DELIVERED_TEXT })
    // Once is enough: nothing else is withdrawn the next time.
    expect(await f.bots.service.withdrawQueued((id, node) => !reach.canReach(id, node))).toBe(0)
  })
})

describe('who changes it', () => {
  it('a device changes it only with Full bot access, through its own rows; bots.update takes a name, a look and a sentence only', () => {
    for (const method of BOT_DEVICE_METHODS) {
      expect(BOT_METHODS[method].level, method).toBe('full')
      expect(Object.keys(REMOTE_BOT_METHODS)).toContain(method)
      expect(Object.keys(BRIDGE_REMOTE_METHODS)).not.toContain(method)
      expect(classifyRoutedMethod(method)).toMatchObject({ kind: 'local' })
    }
    // The device switch is a Devices limit: local to this computer, never routed, not callable by a device.
    expect(NET_LOCAL_METHODS).toContain('bridge.policy')
    expect(classifyRoutedMethod('bridge.policy')).toMatchObject({ kind: 'local' })
    expect(classifyRoutedMethod('settings.set')).toMatchObject({ kind: 'local' })
    // Whether a bot takes offered messages is this computer's alone: no device sets it, at any bot access.
    expect(BOT_METHODS['bots.devices.offers'].level).toBe('local')
    expect(Object.keys(REMOTE_BOT_METHODS)).not.toContain('bots.devices.offers')
    expect(classifyRoutedMethod('bots.devices.offers')).toMatchObject({ kind: 'local' })
    // Nor one device's whole list.
    for (const method of BOTS_FOR_DEVICE_METHODS) {
      expect(Object.keys(REMOTE_BOT_METHODS)).not.toContain(method)
      expect(classifyRoutedMethod(method)).toMatchObject({ kind: 'local' })
    }
    for (const extra of [{ access: { mode: 'all' } }, { devices: [PHONE] }, { mode: 'all' }])
      expect(() => validateRemoteBotParams('bots.update', { botId: 'bot-0123456789ab', name: 'Pip', ...extra })).toThrow(NetError)
    expect(() => validateRemoteBotParams('bots.create', { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy', clientRequestId: 'c1', access: { mode: 'all' } })).toThrow(NetError)
    // A device making a bot asks for every device or for the home and itself; it can't name other devices or leave itself out.
    for (const reach of ['this_computer', 'chosen', { mode: 'chosen', nodes: [LAPTOP] }, [PHONE]])
      expect(() => validateRemoteBotParams('bots.create', { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy', clientRequestId: 'c1', reach }), JSON.stringify(reach)).toThrow(NetError)
  })

  it('only this computer\'s window or command line may read or set it: a call through Bridge or any other client is refused', async () => {
    const botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    const domains = new DomainHandlerRegistry()
    const source: BotDevicesSource = {
      assertBot: (id) => { if (id !== botId) throw Object.assign(new Error('gone'), { code: 'bot_not_found' }) },
      store,
      devices: async () => [{ node: PHONE, name: 'Pocket', kind: 'phone' }]
    }
    const device: BotsForDeviceSource = {
      devices: source.devices,
      bots: () => f.bots.service.list().bots,
      access: store,
      reach: () => ({ deviceReaches: (id, node) => store.get(id).access.mode === 'chosen' && node === PHONE, deviceBlocked: () => false, botsPicked: () => undefined })
    }
    registerBotDeviceMethods(domains, async () => ({ bot: source, device }))
    const entries = (domains as unknown as { entries: Map<string, { validate(p: unknown): unknown; handle(c: unknown, p: unknown, b: unknown): Promise<unknown> }> }).entries
    const forDevice = entries.get('bots.forDevice.set')!
    const entry = entries.get('bots.devices.set')!
    const set = (connection: unknown, access: BotDeviceAccess) =>
      entry.handle({ connection }, entry.validate({ botId, access }), { profileId: 'p', epoch: 1 })
    const routed = { id: 'c1', capabilities: new Set(), clientType: 'bridge', bridgeCaller: { node: PHONE, user: 'usr_x', maxPermissionMode: 'full' } }
    for (const connection of [routed, { id: 'c2', capabilities: new Set(), clientType: 'unknown' }, { id: 'c3', capabilities: new Set(), clientType: 'test' }, undefined])
    {
      await expect(set(connection, { mode: 'chosen', nodes: [PHONE] })).rejects.toMatchObject({ code: 'forbidden' })
      await expect(forDevice.handle({ connection }, forDevice.validate({ node: PHONE, botIds: [botId] }), { profileId: 'p', epoch: 1 })).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(store.get(botId).access).toEqual({ mode: 'this_computer' })
    // An earlier build's every device, which left out the ones added later, is no choice now.
    expect(() => entry.validate({ botId, access: { mode: 'all' } })).toThrow(expect.objectContaining({ code: 'invalid_params' }))
    await expect(set({ id: 'c4', capabilities: new Set(), clientType: 'gui' }, { mode: 'chosen', nodes: [PHONE] })).resolves.toMatchObject({ access: { mode: 'chosen', nodes: [PHONE] } })
    await expect(set({ id: 'c5', capabilities: new Set(), clientType: 'cli' }, { mode: 'this_computer' })).resolves.toMatchObject({ access: { mode: 'this_computer' } })
    // A device that is not on the account can't be picked.
    await expect(set({ id: 'c6', capabilities: new Set(), clientType: 'gui' }, { mode: 'chosen', nodes: [LAPTOP] })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(set({ id: 'c6', capabilities: new Set(), clientType: 'gui' }, { mode: 'every_device', except: [LAPTOP] })).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(forDevice.handle({ connection: { id: 'c7', capabilities: new Set(), clientType: 'cli' } }, forDevice.validate({ node: PHONE, botIds: [botId] }), { profileId: 'p', epoch: 1 }))
      .resolves.toMatchObject({ bots: [{ botId, name: 'Penny', on: true }] })
    expect(store.get(botId).access).toEqual({ mode: 'chosen', nodes: [PHONE] })
  })

  it('while the account\'s devices can\'t be read, a device names no other device: refused before it runs, and nothing is saved', async () => {
    const botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    onBoth(botId)
    const { reach } = reachOver(store)
    let known: string[] | undefined
    const devices = { store, devices: async () => [], known: () => known }
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach, devices, madeBy: keepMakerInReach(store, reach) })
    const look = { colour: 'teal', accessory: 'cap' }
    const stranger = newId('node')
    const count = () => f.bots.service.list().bots.length
    const before = count()
    const unread = { code: 'bad_request', details: { reason: 'bot_devices_unread' } }
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'chosen', nodes: [stranger] } }, as(PHONE))).toMatchObject(unread)
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'chosen', nodes: [LAPTOP] } }, as(PHONE))).toMatchObject(unread)
    expect(await outcome(methods, 'bots.create', { look, description: 'Tidy', clientRequestId: 'unread-1', access: { mode: 'chosen', nodes: [stranger] } }, as(PHONE))).toMatchObject(unread)
    expect(store.get(botId).access).toEqual({ mode: 'chosen', nodes: [PHONE, LAPTOP] })
    expect(count()).toBe(before)
    // Naming only itself, or no device, needs no check: it is the calling device.
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'chosen', nodes: [PHONE] } }, as(PHONE))).toEqual({ ok: true })
    expect(store.get(botId).access).toEqual({ mode: 'chosen', nodes: [PHONE] })
    expect(await outcome(methods, 'bots.create', { look, description: 'Tidy', clientRequestId: 'unread-2' }, as(PHONE))).toEqual({ ok: true })
    expect(count()).toBe(before + 1)
    // Once read, the account's devices are taken and others are not.
    known = [PHONE, LAPTOP]
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'chosen', nodes: [LAPTOP] } }, as(PHONE))).toEqual({ ok: true })
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'chosen', nodes: [stranger] } }, as(PHONE))).toMatchObject({ code: 'bad_request', details: { reason: 'bot_devices_unknown' } })
    // Every device from a device: it never leaves itself out, and leaves out only devices of the account.
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'every_device', except: [PHONE, LAPTOP] } }, as(PHONE))).toEqual({ ok: true })
    expect(store.get(botId).access).toEqual({ mode: 'every_device', except: [LAPTOP] })
    expect(await outcome(methods, 'bots.devices.set', { botId, access: { mode: 'every_device', except: [stranger] } }, as(PHONE))).toMatchObject({ code: 'bad_request', details: { reason: 'bot_devices_unknown' } })
  })
})

/**
 * Which devices reach a bot, chosen as it is made. The inputs: who makes it (New bot on this computer, a device asking for
 * the home and itself, a device asking for every device, a device asking for nothing), what is stored before (nothing, a
 * file that can't be read), and what follows (a device watching its lists all along, a retry of the same request, a
 * failure before or after the bot is published, the owner walling it off while the device's create is finishing). A
 * crash and restart is in `tests/bots/botReachRestart.test.ts`.
 */
describe('a choice made when the bot is made', () => {
  const LOOK = { colour: 'teal', accessory: 'cap' }
  /** Every bot a device's lists carried at any moment something about bots changed: a bot announced, or a choice saved. */
  function watchLists(reach: BotReachPort, reader: string) {
    const seen = new Set<string>()
    const look = () => { for (const bot of readLists(listsServices(f, reach), reader).bots) seen.add(bot.id) }
    for (const event of ['changed', 'message', 'activity']) f.bots.events.on(event, look)
    store.onChange(look)
    return seen
  }
  const ids = (reach: BotReachPort, reader: string) => readLists(listsServices(f, reach), reader).bots.map((bot) => bot.id)
  const stored = () => (JSON.parse(readFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), 'utf8')) as { bots: Record<string, BotDeviceAccess> }).bots

  it('a new bot reaches only its own computer: a device watching its lists never sees it, whatever New bot or an older app sent', async () => {
    const { reach } = reachOver(store)
    const phone = watchLists(reach, PHONE)
    const asked: Array<[string, Parameters<typeof createBot>[1]]> = [
      ['nothing', { name: 'Diary', reply: 'Hi.' }],
      ['this computer', { name: 'Notes', reply: 'Hi.', access: { mode: 'this_computer' } }],
      // An app from before the lists sends its Everywhere.
      ['an older app\'s Everywhere', { name: 'Shopping', reply: 'Hi.', access: { mode: 'all' } as never }]
    ]
    for (const [name, input] of asked) {
      const botId = (await createBot(f, input)).botId
      expect(phone.has(botId), name).toBe(false)
      expect(reach.canReach(botId, LAPTOP), name).toBe(false)
      // This computer's window lists it, and its menu has nothing to make private.
      expect(f.bots.service.list().bots.find((bot) => bot.id === botId)?.reach, name).toBe('this_computer')
    }
  })

  it('a bot made from another device reaches this computer and its maker, and no other device ever sees it, whatever reach it asked for', async () => {
    const { reach } = reachOver(store)
    const laptop = watchLists(reach, LAPTOP)
    const methods = remoteBotMethods({ bots: () => f.bots.service, reach, madeBy: keepMakerInReach(store, reach) })
    const create = methods.find((entry) => entry.method === 'bots.create')!
    // `all` comes from a phone made before the lists were explicit: it is taken as the home and the maker, not refused.
    for (const [index, asked] of [{ reach: 'home_and_maker' }, { reach: 'all' }, {}].entries()) {
      const made = (await create.handle(create.validate!({ look: LOOK, name: 'Notes', description: 'Tidy my notes', clientRequestId: `phone-c${index}`, ...asked }), as(PHONE))) as { bot: { id: string } }
      expect(store.get(made.bot.id).access, JSON.stringify(asked)).toEqual({ mode: 'chosen', nodes: [PHONE] })
      expect(laptop.has(made.bot.id), JSON.stringify(asked)).toBe(false)
      expect(ids(reach, PHONE), JSON.stringify(asked)).toContain(made.bot.id)
      // Which devices reach it stays on this computer: the device's answer does not say.
      expect(made.bot).not.toHaveProperty('reach')
    }
  })

  it('the device that made a bot never widens a choice saved for it, such as the owner walling it off while the create finished', async () => {
    const { reach } = reachOver(store)
    // What is stored can't be read: a bot made without a choice would stand at this computer alone, and gain its maker.
    writeFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), '{ nope')
    const service = f.bots.service
    // The owner sees the new bot on this computer and makes it private before the phone's create has answered.
    const port = Object.assign(Object.create(service) as typeof service, {
      create: async (input: Parameters<typeof service.create>[0]) => {
        const result = await service.create(input)
        store.set(result.bot.id, { mode: 'this_computer' })
        return result
      }
    })
    const methods = remoteBotMethods({ bots: () => port, reach, madeBy: keepMakerInReach(store, reach) })
    const create = methods.find((entry) => entry.method === 'bots.create')!
    const made = (await create.handle(create.validate!({ look: LOOK, name: 'Notes', description: 'Tidy my notes', clientRequestId: 'phone-c1' }), as(PHONE))) as { bot: { id: string } }
    expect(store.get(made.bot.id).access).toEqual({ mode: 'this_computer' })
    expect(reach.canReach(made.bot.id, PHONE)).toBe(false)
  })
})

describe('what is stored', () => {
  /**
   * The one-time snapshot on update. Rows: what an earlier build stored for a bot (All my devices, nothing, this computer,
   * chosen devices, a value it can't read, or a file with `missing: this_computer` after a bad file), and which devices
   * are linked when the snapshot runs (two, or none).
   */
  const A = 'bot-aaaaaaaaaaaa', B = 'bot-bbbbbbbbbbbb', C = 'bot-cccccccccccc', D = 'bot-dddddddddddd', E = 'bot-eeeeeeeeeeee'
  const earlier = (file: unknown) => {
    rmSync(join(dir, BOT_DEVICE_ACCESS_FILE), { force: true })
    if (file !== undefined) writeFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), JSON.stringify(file))
    return new BotDeviceAccessStore(dir)
  }
  it.each([
    ['All my devices, with two linked', { version: 1, bots: { [A]: { mode: 'all' } } }, [PHONE, LAPTOP], { mode: 'this_computer' }, { mode: 'chosen', nodes: [PHONE, LAPTOP] }],
    ['no choice stored, with two linked', { version: 1, bots: {} }, [PHONE, LAPTOP], { mode: 'this_computer' }, { mode: 'chosen', nodes: [PHONE, LAPTOP] }],
    ['no file at all, with two linked', undefined, [PHONE, LAPTOP], { mode: 'this_computer' }, { mode: 'chosen', nodes: [PHONE, LAPTOP] }],
    ['All my devices, with none linked', { version: 1, bots: { [A]: { mode: 'all' } } }, [], { mode: 'this_computer' }, { mode: 'this_computer' }],
    ['this computer', { version: 1, bots: { [A]: { mode: 'this_computer' } } }, [PHONE, LAPTOP], { mode: 'this_computer' }, { mode: 'this_computer' }],
    ['chosen devices', { version: 1, bots: { [A]: { mode: 'chosen', nodes: [LAPTOP] } } }, [PHONE, LAPTOP], { mode: 'chosen', nodes: [LAPTOP] }, { mode: 'chosen', nodes: [LAPTOP] }],
    ['a value it can\'t read', { version: 1, bots: { [A]: { mode: 'everyone' } } }, [PHONE, LAPTOP], { mode: 'this_computer' }, { mode: 'this_computer' }],
    ['no choice, after a file that could not be read', { version: 1, bots: {}, missing: 'this_computer' }, [PHONE, LAPTOP], { mode: 'this_computer' }, { mode: 'this_computer' }]
  ] as const)('on update, %s: no other device reaches it until the snapshot, which gives it the devices linked then', (_name, file, devices, before, after) => {
    const fresh = earlier(file)
    // Until the snapshot, an earlier build's every device reads as this computer alone: no device reaches it in between.
    expect(fresh.get(A).access).toEqual(before)
    expect(fresh.needsSnapshot()).toBe(true)
    expect(fresh.snapshot([A], devices)).toBe(true)
    expect(fresh.get(A).access).toEqual(after)
    expect(JSON.parse(readFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), 'utf8'))).toMatchObject({ version: 2 })
  })

  it('carries an older pairing choice across a new pairing and forgets it on removal', () => {
    earlier({ version: 2, bots: { [A]: { mode: 'chosen', nodes: [PHONE] } } })
    const device = `cmp_${'9'.repeat(26)}`
    let active: string | undefined = PHONE
    const devices = {
      key: (node: string) => node === PHONE || node === LAPTOP ? device : node,
      pairings: (key: string) => key === device && active ? [{ node: active, blocked: false }] : []
    }
    new BotDeviceAccessStore(dir, undefined, devices).migrateDeviceKeys()
    const restarted = new BotDeviceAccessStore(dir, undefined, devices)
    active = undefined
    restarted.dropDevices(() => false)
    expect(restarted.get(A).access).toEqual({ mode: 'chosen', nodes: [] })
    active = LAPTOP
    expect(restarted.get(A).access).toEqual({ mode: 'chosen', nodes: [LAPTOP] })
    restarted.forgetDevice(LAPTOP)
    expect(restarted.get(A).access).toEqual({ mode: 'chosen', nodes: [] })
  })

  it('sets one device\'s bots whole: every other device keeps what it has', () => {
    const fresh = earlier({ version: 2, bots: {
      [A]: { mode: 'chosen', nodes: [LAPTOP, PHONE] }, [B]: { mode: 'every_device' }, [C]: { mode: 'every_device', except: [PHONE, LAPTOP] }, [D]: { mode: 'chosen', nodes: [PHONE] }
    } })
    const writes = vi.fn()
    fresh.onChange(writes)
    fresh.setForDevice(PHONE, [A, B, C, D, E], new Set([C, E]))
    const stored = () => [A, B, C, D, E].map((id) => new BotDeviceAccessStore(dir).get(id).access)
    expect(stored()).toEqual([
      { mode: 'chosen', nodes: [LAPTOP] }, { mode: 'every_device', except: [PHONE] }, { mode: 'every_device', except: [LAPTOP] }, { mode: 'this_computer' }, { mode: 'chosen', nodes: [PHONE] }
    ])
    // The same list again writes nothing.
    fresh.setForDevice(PHONE, [A, B, C, D, E], new Set([C, E]))
    expect(writes).toHaveBeenCalledTimes(1)
    // Forgotten, the device is picked for none and left out of none.
    fresh.forgetDevice(PHONE)
    expect(stored()).toEqual([
      { mode: 'chosen', nodes: [LAPTOP] }, { mode: 'every_device' }, { mode: 'every_device', except: [LAPTOP] }, { mode: 'this_computer' }, { mode: 'chosen', nodes: [] }
    ])
  })

  it('the snapshot runs once: a restart, or a device linked since, changes nothing; a bot without a choice after it reaches this computer alone', () => {
    const fresh = earlier({ version: 1, bots: { [A]: { mode: 'all' } } })
    expect(fresh.snapshot([A, B], [PHONE])).toBe(true)
    const restarted = new BotDeviceAccessStore(dir)
    expect(restarted.needsSnapshot()).toBe(false)
    // LAPTOP is linked later: the snapshot does not run again, and it reaches no existing bot.
    expect(restarted.snapshot([A, B, C], [PHONE, LAPTOP])).toBe(false)
    expect(restarted.get(A).access).toEqual({ mode: 'chosen', nodes: [PHONE] })
    expect(restarted.get(B).access).toEqual({ mode: 'chosen', nodes: [PHONE] })
    expect(restarted.get(C).access).toEqual({ mode: 'this_computer' })
    const { reach } = reachOver(restarted)
    for (const botId of [A, B, C]) expect(reach.canReach(botId, LAPTOP), botId).toBe(false)
  })

  it('what can\'t be read means only this computer, and the next change keeps the rest there', () => {
    const cases: Array<[string, string]> = [
      ['not JSON', '{ nope'],
      ['another version', JSON.stringify({ version: 3, bots: {} })],
      ['bots not an object', JSON.stringify({ version: 1, bots: [] })],
      ['an unknown default', JSON.stringify({ version: 1, bots: {}, missing: 'all' })],
      ['a default at version 2', JSON.stringify({ version: 2, bots: {}, missing: 'this_computer' })]
    ]
    for (const [name, text] of cases) {
      writeFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), text)
      const fresh = new BotDeviceAccessStore(dir)
      expect(fresh.get('bot-aaaaaaaaaaaa'), name).toEqual({ access: { mode: 'this_computer' }, unreadable: true })
    }
    // One entry that can't be read holds back that bot only; at version 2 "every device" is one of those.
    writeFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), JSON.stringify({ version: 2, bots: { 'bot-aaaaaaaaaaaa': { mode: 'chosen', nodes: ['../x'] }, 'bot-bbbbbbbbbbbb': { mode: 'all' }, 'bot-dddddddddddd': { mode: 'chosen', nodes: [PHONE] } } }))
    const partly = new BotDeviceAccessStore(dir)
    expect(partly.get('bot-aaaaaaaaaaaa')).toEqual({ access: { mode: 'this_computer' }, unreadable: true })
    expect(partly.get('bot-bbbbbbbbbbbb')).toEqual({ access: { mode: 'this_computer' }, unreadable: true })
    expect(partly.get('bot-dddddddddddd')).toEqual({ access: { mode: 'chosen', nodes: [PHONE] }, unreadable: false })
    expect(partly.get('bot-cccccccccccc')).toEqual({ access: { mode: 'this_computer' }, unreadable: false })
    // A file that can't be read is put aside at the next change, and the other bots stay on this computer.
    writeFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), '{ nope')
    const broken = new BotDeviceAccessStore(dir, () => 42)
    broken.set('bot-aaaaaaaaaaaa', { mode: 'chosen', nodes: [PHONE] })
    expect(readdirSync(dir)).toContain(`${BOT_DEVICE_ACCESS_FILE}.corrupt-42`)
    expect(broken.get('bot-aaaaaaaaaaaa')).toEqual({ access: { mode: 'chosen', nodes: [PHONE] }, unreadable: false })
    expect(broken.get('bot-bbbbbbbbbbbb').access).toEqual({ mode: 'this_computer' })
    expect(JSON.parse(readFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), 'utf8'))).toEqual({ version: 2, bots: { 'bot-aaaaaaaaaaaa': { mode: 'chosen', nodes: [PHONE] } } })
  })

  it.each([
    ['one bot\'s devices', (broken: BotDeviceAccessStore) => broken.set(A, { mode: 'chosen', nodes: [LAPTOP] })],
    ['one device\'s bots', (broken: BotDeviceAccessStore) => broken.setForDevice(LAPTOP, [A, B], new Set([A]))],
    ['the one-time snapshot', (broken: BotDeviceAccessStore) => { broken.snapshot([A, B], [PHONE, LAPTOP]) }]
  ])('a file that can\'t be read stays where it is until its replacement is written: %s that can\'t be saved shares no bot after a restart', (_name, change) => {
    writeFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), '{ nope')
    disk.full = true
    try {
      expect(() => change(new BotDeviceAccessStore(dir))).toThrow('no space')
    } finally {
      disk.full = false
    }
    expect(readFileSync(join(dir, BOT_DEVICE_ACCESS_FILE), 'utf8')).toBe('{ nope')
    const restarted = new BotDeviceAccessStore(dir)
    expect(restarted.get(A)).toEqual({ access: { mode: 'this_computer' }, unreadable: true })
    restarted.snapshot([A, B], [PHONE, LAPTOP])
    for (const bot of [A, B]) expect(restarted.get(bot).access).toEqual({ mode: 'this_computer' })
    expect(readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toHaveLength(1)
  })

  it.each([['kept beside under a second name', false], ['on a disk without second names, moved', true]])(
    'a file this account may not even read is in its place until the new one is on the disk: %s', (_name, plain) => {
      const path = join(dir, BOT_DEVICE_ACCESS_FILE)
      const names = () => readdirSync(dir).filter((name) => name.startsWith(BOT_DEVICE_ACCESS_FILE)).sort()
      const old = JSON.stringify({ version: 2, bots: { [B]: { mode: 'chosen', nodes: [PHONE] } } })
      writeFileSync(path, old)
      chmodSync(path, 0o000)
      Object.assign(disk, { full: true, plain })
      try {
        expect(() => new BotDeviceAccessStore(dir, () => 42).set(A, { mode: 'chosen', nodes: [LAPTOP] })).toThrow('no space')
        expect(names()).toEqual([BOT_DEVICE_ACCESS_FILE])
        disk.full = false
        new BotDeviceAccessStore(dir, () => 42).set(A, { mode: 'chosen', nodes: [LAPTOP] })
      } finally {
        Object.assign(disk, { full: false, plain: false })
      }
      expect(names()).toEqual([BOT_DEVICE_ACCESS_FILE, `${BOT_DEVICE_ACCESS_FILE}.corrupt-42`])
      expect(new BotDeviceAccessStore(dir).get(A).access).toEqual({ mode: 'chosen', nodes: [LAPTOP] })
      chmodSync(`${path}.corrupt-42`, 0o600)
      expect(readFileSync(`${path}.corrupt-42`, 'utf8')).toBe(old)
    })

  it('no file, beside one an earlier build put aside before it stopped, is not a profile from before the lists: no bot is shared', () => {
    rmSync(join(dir, BOT_DEVICE_ACCESS_FILE), { force: true })
    writeFileSync(join(dir, `${BOT_DEVICE_ACCESS_FILE}.corrupt-42`), '{ nope')
    const restarted = new BotDeviceAccessStore(dir)
    expect(restarted.get(A)).toEqual({ access: { mode: 'this_computer' }, unreadable: true })
    expect(restarted.snapshot([A, B], [PHONE, LAPTOP])).toBe(true)
    for (const bot of [A, B]) expect(new BotDeviceAccessStore(dir).get(bot).access).toEqual({ mode: 'this_computer' })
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
  store.set(botId, { mode: 'chosen', nodes: [PHONE] })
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
  store.set(botId, { mode: 'chosen', nodes: [LAPTOP] })
  expect(await outcome(methods, 'bots.actions.answer', params, context)).toMatchObject({ code: 'stream_unknown' })
  expect(() => method.authorizeResult!('execution-action-one', context.caller)).toThrow(NetError)
  // Taking Reach away after admission is checked in the real handler too.
  await expect(method.handle(params, context)).rejects.toMatchObject({ code: 'stream_unknown' })
  store.set(botId, { mode: 'chosen', nodes: [PHONE] })
  switchOff(PHONE)
  expect(await outcome(methods, 'bots.actions.answer', params, context)).toMatchObject({ code: 'forbidden', details: { reason: 'bots_off' } })
  expect(backend).toHaveBeenCalledTimes(1)
})
