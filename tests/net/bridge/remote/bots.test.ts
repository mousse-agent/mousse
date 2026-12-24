/**
 * The owner's personal bots from a phone: the `bots.*` remote methods (exact params, files only staged or by their place
 * in the bot's files folder, plain refusals, no paths or instance ids in what they return) and the bots in the lists
 * stream.
 */
import { BrowserHostTransportError } from '../../../../src/shared/browserHostTransport'
import { TabControls } from '../../../../src/mms/browser/TabControl'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RpcRefusal } from '../../../../src/mms/net/sync/rpcDispatcher'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../../../src/mms/net/contracts'
import { REMOTE_BOT_METHODS, fittedBotPage, remoteBotMessage, remoteBotMethods, remoteBotSummary, validateRemoteBotParams, type RemoteBotMethod, type RemoteBotsPort } from '../../../../src/mms/bridge/remote/RemoteBots'
import type { ListsServices } from '../../../../src/mms/bridge/live/lists'
import { BotStaging } from '../../../../src/mms/bridge/remote/botStaging'
import { looksLikeSvg } from '../../../../src/mms/bridge/remote/botFiles'
import { botsFeedSource, type BotStreamsServices } from '../../../../src/mms/bridge/live/bots'
import { isShownFileRef, isSvgName, parseShownFileRef, shownFileRef } from '../../../../src/shared/bots/personal/remoteFiles'
import type { BotChatMessage, BotLaunchedThread, BotSummary } from '../../../../src/shared/bots/personal/chat'
import { qualifyId } from '../../../../src/shared/threadRef'
import type { PermissionMode } from '../../../../src/shared/permissionMode'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from '../../../bots/botFixture'
import type { BotLevel } from '../../../../src/shared/net/local'

const at = '2026-11-07T09:00:00.000Z'
const BOT = 'bot-0123456789ab'
const ASK = 'esc_00000000-0000-0000-0000-000000000000'
const context = { caller: { node: 'n', user: 'u' } } as unknown as RpcContext

/** Calls a method the way the dispatcher does for a new execution: validate, authorize, authorizeNew, handle. */
async function call(methods: RpcMethod[], name: RemoteBotMethod, params: unknown, caller: RpcContext = context): Promise<unknown> {
  const method = methods.find((entry) => entry.method === name)!
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, caller)
  await method.authorizeNew?.(valid, caller)
  return method.handle(valid, caller)
}

async function refused(work: () => Promise<unknown>): Promise<NetError> {
  try {
    await work()
  } catch (error) {
    expect(error).toBeInstanceOf(NetError)
    return error as NetError
  }
  throw new Error('expected a refusal')
}

describe('bot method params', () => {
  const bad = (method: RemoteBotMethod, params: unknown) =>
    expect(() => validateRemoteBotParams(method, params)).toThrow(NetError)

  it('a thread\'s message says only that its turn is held as a webhook\'s, or nothing', () => {
    const message = { botId: BOT, thread: { id: 'thread-1', title: 'Desk' }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000001' }
    expect(validateRemoteBotParams('bots.threadMessage.send', message)).toBeTruthy()
    expect(validateRemoteBotParams('bots.threadMessage.send', { ...message, webhookRooted: true })).toBeTruthy()
    for (const webhookRooted of [false, 'unknown']) bad('bots.threadMessage.send', { ...message, webhookRooted })
  })

  it('names a picture a message shows anywhere on the bot’s computer as one plain place, read back as that message and path alone', () => {
    // Each row: the path as a message shows it, and whether it can be named.
    const paths: Array<[string, boolean]> = [
      ['C:/Users/me/.mousse-wt/4bd/thread-ef5a55/.mousse-dev/qa/shots/guided.png', true],
      ['C:\\Users\\me\\Pictures\\a shot (1).png', true],
      ['/home/me/Pictures/über 写真.webp', true],
      [`/home/me/${'deep/'.repeat(200)}a.png`, false]
    ]
    for (const [path, named] of paths) {
      const ref = shownFileRef('bm_botmsg_1', path)
      expect({ path, named: ref !== undefined }).toEqual({ path, named })
      if (!ref) continue
      expect(validateRemoteBotParams('bots.chat.file', { botId: BOT, path: ref })).toBeTruthy()
      expect(isShownFileRef(ref)).toBe(true)
      expect(parseShownFileRef(ref)).toEqual({ messageId: 'bm_botmsg_1', path })
    }
    // No message id that is not one, and nothing read back that `shownFileRef` did not write.
    expect(shownFileRef('../m1', '/home/me/a.png')).toBeUndefined()
    const ref = shownFileRef('m1', '/home/me/a.png')!
    for (const other of [ref.replace('/a.png', '/b.png'), `${ref}/more`, '.mousse-shown/m1/AAAA/a.png', 'images/a.png'])
      expect(parseShownFileRef(other)).toBeUndefined()
  })

  it('takes a question\'s answer from another device as one tap, or a card\'s answers together, never both', () => {
    const base = { botId: BOT, questionId: 'q_00000000-0000-0000-0000-000000000000', clientRequestId: 'r-q' }
    expect(validateRemoteBotParams('bots.questions.answer', { ...base, choice: 'Yes' })).toBeTruthy()
    expect(validateRemoteBotParams('bots.questions.answer', { ...base, answers: [{ choice: 'Yes' }, { text: '  my own\nwords ' }] })).toBeTruthy()
    // Neither, both, none, an answer that is both a tap and words, and more answers than a card holds.
    bad('bots.questions.answer', base)
    bad('bots.questions.answer', { ...base, choice: 'Yes', answers: [{ choice: 'Yes' }] })
    bad('bots.questions.answer', { ...base, answers: [] })
    bad('bots.questions.answer', { ...base, answers: [{ choice: 'Yes', text: 'No' }] })
    bad('bots.questions.answer', { ...base, answers: [{ choice: 'a' }, { choice: 'b' }, { choice: 'c' }, { choice: 'd' }] })
  })

  it('tells an SVG by its name as a file system keeps it, and by its bytes however they are written', () => {
    for (const name of ['a.svg', 'evil.svg.', 'EVIL.SVG ', 'a.svgz..', 'x.SvG. .']) expect(isSvgName(name)).toBe(true)
    for (const name of ['x.svg.png', 'svg', 'a.png.']) expect(isSvgName(name)).toBe(false)
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    const utf16be = Buffer.from(svg, 'utf16le').swap16()
    const svgFiles: Array<[string, Buffer, boolean]> = [
      ['plain', Buffer.from(svg), true],
      ['UTF-8 mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(svg)]), true],
      ['UTF-16 LE mark', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(svg, 'utf16le')]), true],
      ['UTF-16 BE, no mark', utf16be, true],
      ['declaration, comment, doctype with its own declarations', Buffer.from(`<?xml version="1.0"?>\n<!--${'c'.repeat(5000)}-->\n<!DOCTYPE x [ <!ENTITY a "b>c"> ]>\n${svg}`), true],
      ['namespace prefix', Buffer.from('<x:svg xmlns:x="http://www.w3.org/2000/svg"/>'), true],
      ['SVG doctype', Buffer.from('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><g/>'), true],
      ['gzip', gzipSync(Buffer.from(svg)), true],
      ['start of a longer file, all white space', Buffer.alloc(64 * 1024, 0x20), false]
    ]
    for (const [label, bytes, whole] of svgFiles) expect([label, looksLikeSvg(bytes, whole)]).toEqual([label, true])
    const others: Array<[string, Buffer]> = [
      ['PNG', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(svg)])],
      ['PDF with an svg inside', Buffer.from(`%PDF-1.7\n${svg}`)],
      ['HTML with an inline svg', Buffer.from(`<!doctype html><html><body>${svg}</body></html>`)],
      ['Markdown starting with a comment', Buffer.from(`<!-- notes -->\n# Title\n${svg}`)],
      ['gzip of text', gzipSync(Buffer.from('hello, world'))],
      ['a whole file of white space', Buffer.from('   \n')]
    ]
    for (const [label, bytes] of others) expect([label, looksLikeSvg(bytes, true)]).toEqual([label, false])
  })
})

describe('what a phone sees of a bot', () => {
  it('drops attachment paths and instance ids', () => {
    const message: BotChatMessage = {
      seq: 1, id: 'm1', at, author: 'owner', kind: 'error', text: 'x', chips: [],
      attachments: [{ name: 'list.txt', path: '/home/me/bots/files/list.txt' }],
      error: { text: 'Sign in again', action: { kind: 'sign_in', label: 'Sign in', instanceId: 'claude:bots' } }
    }
    const seen = remoteBotMessage(message, BOT)
    expect(seen.attachments).toEqual([{ name: 'list.txt', mime: 'text/plain' }])
    expect(remoteBotMessage({ ...message, attachments: [{ name: 'Shot.PNG', path: '/home/me/bots/files/Shot.PNG' }, { name: 'x.svg', path: '/x.svg' }] }, BOT).attachments)
      .toEqual([{ name: 'Shot.PNG', mime: 'image/png', image: true }, { name: 'x.svg', mime: 'application/octet-stream' }])
    // A file's place is named only in the folder of the bot whose chat it is: another bot's file is named by its name.
    const OTHER = 'bot-ba9876543210'
    const placed = { ...message, attachments: [{ name: 'a.png', path: `/home/me/bots/files/${BOT}/a.png` }, { name: 'b.png', path: `/home/me/bots/files/${OTHER}/b.png` }] }
    expect(remoteBotMessage(placed, BOT).attachments).toEqual([{ name: 'a.png', mime: 'image/png', image: true, path: 'a.png' }, { name: 'b.png', mime: 'image/png', image: true }])
    expect(seen.error).toEqual({ text: 'Sign in again', action: { kind: 'sign_in', label: 'Sign in' } })
    expect(JSON.stringify(seen)).not.toMatch(/home\/me|claude:bots/)
    const summary = { id: BOT, name: 'Penny', error: { text: 'e', action: { kind: 'sign_in', label: 'Sign in', instanceId: 'claude:bots' } } } as BotSummary
    expect(remoteBotSummary(summary).error).toEqual({ text: 'e', action: { kind: 'sign_in', label: 'Sign in' } })
  })

  it('a phone gets the bot as its lists carry it, in a direct answer and in its feed; a computer gets every thread', async () => {
    const thread = (threadId: string, title: string): BotLaunchedThread => ({ threadId, title, status: 'running', startedAt: at, updatedAt: at })
    const far = qualifyId(newId('node'), 'far')
    const summary = { id: BOT, name: 'Penny', state: 'working', stateText: 'Managing 2 threads', threads: [thread('here', 'Here'), { ...thread(far, 'There'), computer: 'Studio', computerKey: 'ab'.repeat(32) }] } as BotSummary
    const reach = { canReach: () => true, level: () => 'use' as const, hiddenFor: () => undefined, isPhone: (node: string) => node === 'phone' }
    const phone = { caller: { node: 'phone', user: 'u' } } as unknown as RpcContext
    const ids = (bot: { threads?: BotLaunchedThread[] }) => bot.threads?.map((listed) => listed.threadId)
    const methods = remoteBotMethods({ bots: () => ({ get: () => ({ summary }), pause: () => ({ bot: summary }) }) as unknown as RemoteBotsPort, reach })
    expect(ids(((await call(methods, 'bots.get', { botId: BOT }, phone)) as { summary: BotSummary }).summary)).toEqual(['here'])
    expect(ids(((await call(methods, 'bots.get', { botId: BOT })) as { summary: BotSummary }).summary)).toEqual(['here', far])
    const feed = (reader: string) => {
      const services = {
        personalBots: { service: { list: () => ({ bots: [summary] }) }, feedTelling: () => ({ readSeq: 0 }), liveActivity: () => undefined },
        botReach: reach
      } as unknown as BotStreamsServices
      return JSON.parse(JSON.stringify(botsFeedSource(services, reader).full(reader as NodeId))) as { bots: BotSummary[] }
    }
    expect(ids(feed('phone').bots[0]!)).toEqual(['here'])
    expect(JSON.stringify(feed('phone'))).not.toContain('computerKey')
    expect(ids(feed('nod_computer').bots[0]!)).toEqual(['here', far])
  })
})

describe('bot methods on a real bot', () => {
  let f: BotFixture
  let botId: string
  let methods: RpcMethod[]
  beforeEach(async () => {
    f = botFixture()
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    methods = remoteBotMethods({ bots: () => f.bots.service })
  })
  afterEach(() => f.close())

  it('recovers a saved send and remembers a send whose message was removed', async () => {
    const send = methods.find((entry) => entry.method === 'bots.chat.send')!
    const params = send.validate!({ botId, text: 'Sort my notes', clientRequestId: 'phone-lost' })
    expect(await send.recover!(params, context)).toBeUndefined()
    const sent = await call(methods, 'bots.chat.send', params)
    await expect(send.recover!(params, context)).resolves.toEqual(sent)
    f.store.deleteMessages(botId)
    await expect(send.recover!(params, context)).rejects.toMatchObject({ reason: 'message_deleted' })
  })

  it('a device\'s change of the system instructions or the sandbox made from an old view is refused plainly as stale', async () => {
    const read = async () => (await call(methods, 'bots.systemInstructions.get', { botId, window: 'person' })) as { text: string; edited: boolean; revision: string }
    const before = await read()
    expect(before.revision).toMatch(/^[0-9a-f]{16}$/)
    const saved = (await call(methods, 'bots.systemInstructions.set', { botId, text: 'My own rules.', window: 'person', expectedRevision: before.revision })) as { edited: boolean; revision: string }
    expect(saved).toMatchObject({ edited: true })
    expect(saved.revision).not.toBe(before.revision)
    // A draft made from the old instructions: refused, as a refusal with its reason (never an uncertain outcome), and
    // nothing changes.
    const handle = (name: RemoteBotMethod, params: Record<string, unknown>) => methods.find((entry) => entry.method === name)!.handle(params, context)
    await expect(handle('bots.systemInstructions.set', { botId, text: 'An older draft.', window: 'person', expectedRevision: before.revision })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'stale')
    await expect(handle('bots.systemInstructions.set', { botId, text: null, window: 'person', expectedRevision: before.revision })).rejects.toBeInstanceOf(RpcRefusal)
    expect(await read()).toMatchObject({ text: 'My own rules.', revision: saved.revision })
    // A device that names no revision saves as before.
    expect(await call(methods, 'bots.systemInstructions.set', { botId, text: 'Newer rules.', window: 'person' })).toMatchObject({ edited: true })
    expect(() => validateRemoteBotParams('bots.systemInstructions.set', { botId, text: 'x', window: 'person', expectedRevision: '' })).toThrow()
    // The sandbox, from a view that is no longer current: a refusal with its reason too.
    const { setting } = (await call(methods, 'bots.sandbox.get', { botId })) as { setting: { revision: number } }
    await expect(handle('bots.sandbox.set', { botId, window: 'person', sandbox: 'off', expectedRevision: setting.revision + 1 })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'stale')
    await expect(handle('bots.sandbox.forward', { botId, window: 'person', change: { open: { port: 3000, to: 'browser' } }, expectedRevision: setting.revision + 1 })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'stale')
    // A server another device closed already: that refusal is known too.
    await expect(handle('bots.sandbox.forward', { botId, window: 'person', change: { close: 'fwd_gone' }, expectedRevision: setting.revision })).rejects.toSatisfy((error: unknown) => error instanceof RpcRefusal && error.reason === 'forward_not_found')
    // Keep allowing that saved its allowance before the command was dropped changed something: never a plain refusal.
    vi.spyOn(f.bots.service, 'sandboxLaunch').mockRejectedValueOnce(Object.assign(new Error('The sandbox setting changed again before this command started, so it was dropped.'), { code: 'stale', details: { allowanceSaved: true } }))
    await expect(handle('bots.sandbox.launch', { botId, window: 'person', launchId: 'rem_1', answer: 'keep_allowing', expectedRevision: setting.revision })).rejects.toSatisfy((error: unknown) => !(error instanceof RpcRefusal))
  })

  it('a memory export that names its ask claims it first: a Not now or a message meanwhile settles nothing, and a retry writes nothing again', async () => {
    await f.bots.service.chatSend({ botId, text: 'Export your memory', clientRequestId: 'm-claim' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { ask: 'export_memory' }, reason: 'You asked.' })
    await finish(f, payload, 'completed', { text: 'Pick a folder.' })
    const askId = chatOf(f, botId).at(-1)!.ask!.askId
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-export-claim-')))
    try {
      const place = join(root, 'exports')
      mkdirSync(place, { recursive: true })
      const exporting = remoteBotMethods({ bots: () => f.bots.service, saveFolders: { homes: () => [join(root, 'data')], rules: () => ({ platform: process.platform, home: join(root, 'home'), env: {} }) } })
      let write!: () => void
      const exported = vi.spyOn(f.bots.service, 'memoryExport').mockImplementation(async (_bot, dir) => {
        await new Promise<void>((resolve) => (write = resolve))
        return { files: [join(dir, 'bot-memory-penny', 'memory.md')] }
      })
      // A failed write leaves the ask open.
      exported.mockRejectedValueOnce(new Error('disk full'))
      await expect(call(exporting, 'bots.memory.export', { botId, dir: place, askId })).rejects.toBeDefined()
      expect(f.store.escalation(askId)?.status).toBe('open')
      const saving = call(exporting, 'bots.memory.export', { botId, dir: place, askId })
      await vi.waitFor(() => expect(write).toBeTypeOf('function'))
      // The owner taps Not now on another device, or a second export comes, while the files are written: each is refused
      // with its reason, plainly, and the ask stays the export's.
      expect(await refused(() => call(methods, 'bots.asks.answer', { botId, askId, answer: 'not_now' }))).toMatchObject({ code: 'conflict', details: { reason: 'ask_busy' } })
      expect(await refused(() => call(exporting, 'bots.memory.export', { botId, dir: place, askId }))).toMatchObject({ code: 'conflict', details: { reason: 'ask_busy' } })
      // Past the checks too (a claim taken after them): a refusal, never an uncertain outcome.
      await expect(f.bots.service.answer(botId, askId, 'not_now')).rejects.toMatchObject({ code: 'ask_busy' })
      const answer = methods.find((entry) => entry.method === 'bots.asks.answer')!
      await expect(answer.handle({ botId, askId, answer: 'not_now' }, context)).rejects.toBeInstanceOf(RpcRefusal)
      expect(f.store.escalation(askId)?.status).toBe('open')
      write()
      expect(await saving).toEqual({ files: [join('bot-memory-penny', 'memory.md')] })
      expect(f.store.escalation(askId)?.status).not.toBe('open')
      // A retry gets the same files, and nothing is written again.
      expect(await call(exporting, 'bots.memory.export', { botId, dir: place, askId })).toEqual({ files: [join('bot-memory-penny', 'memory.md')] })
      expect(exported).toHaveBeenCalledTimes(2)
      // Another folder for the same ask (a second device's stale picker) is told it was answered, and nothing is written.
      const other = join(root, 'elsewhere')
      mkdirSync(other, { recursive: true })
      expect(await refused(() => call(exporting, 'bots.memory.export', { botId, dir: other, askId }))).toMatchObject({ code: 'conflict', details: { reason: 'ask_answered' } })
      expect(exported).toHaveBeenCalledTimes(2)
      // An ask that is no memory export is refused before anything is written.
      expect(() => validateRemoteBotParams('bots.memory.export', { botId, dir: place, askId: 'nope' })).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('the bot level of the calling device', () => {
  const params: Record<RemoteBotMethod, unknown> = {
      'bots.get': { botId: BOT },
      'bots.chat.list': { botId: BOT },
      'bots.chat.attachment': { botId: BOT, messageId: 'm1', index: 0 },
      'bots.chat.file': { botId: BOT, path: 'a.png' },
      'bots.files.list': { botId: BOT },
      'bots.stage': { botId: BOT, clientRequestId: 's1', offset: 0, dataB64: 'aGk=', name: 'a.png', size: 2 },
      'bots.send.open': { botId: BOT, send: `snd_${'1'.repeat(32)}`, items: [{ size: 2, blob: `blb_${'1'.repeat(64)}` }] },
      'bots.applets.get': { botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1' },
      'bots.applets.state.get': { botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1' },
      'bots.applets.state.save': { botId: BOT, messageId: 'm1', appletId: 'a1', revisionId: 'r1', state: { n: 1 } },
      'bots.memory.list': { botId: BOT },
      'bots.chat.send': { botId: BOT, text: 'Hi', clientRequestId: 'r1' },
      'bots.botMessage.send': { botId: BOT, from: { botId: 'bot-0123456789ac', name: 'Loki', chain: 1 }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000000' },
      'bots.botMessage.news': { botId: BOT, from: { botId: 'bot-0123456789ac', name: 'Loki' }, messageId: '00000000-0000-4000-8000-000000000000', clientRequestId: '00000000-0000-4000-8000-000000000002', state: 'done', text: 'Done.' },
      'bots.botMessage.outbox': { botId: BOT },
      'bots.botMessage.carry': { botId: BOT, kind: 'tag', from: { route: '00000000-0000-4000-8000-000000000005', name: 'Loki' }, text: '@Alpha hi', clientRequestId: '00000000-0000-4000-8000-000000000004' },
      'bots.botMessage.outboxOutcome': { botId: BOT, id: '00000000-0000-4000-8000-000000000000', state: 'delivered', clientRequestId: '00000000-0000-4000-8000-000000000003' },
      'bots.threadMessage.send': { botId: BOT, thread: { id: 'thread-1', title: 'Desk' }, message: 'Hi', clientRequestId: '00000000-0000-4000-8000-000000000001' },
      'bots.offers.outcome': { botId: BOT, offerId: '0d6b3b62-8a5b-4b0c-9f1e-2f6c1d1a7b10', state: 'delivered', to: 'Alpha' },
      'bots.chat.stop': { botId: BOT, activationId: 'act_00000000-0000-0000-0000-000000000000' },
      'bots.work.stop': { botId: BOT, workId: 'act_00000000-0000-0000-0000-000000000000' },
      'bots.chat.markRead': { botId: BOT, seq: 1 },
      'bots.chat.typing': { botId: BOT },
      'bots.chat.heard': { botId: BOT, parts: [{ missed: 'Never voiced.' }] },
      'bots.chat.voiceAnswer': { botId: BOT, askId: 'ask-1', values: { speed: 1, processingCues: true, endOfTurnMs: 800 } },
      'bots.asks.answer': { botId: BOT, askId: ASK, answer: 'allow' },
      'bots.actions.answer': { botId: BOT, actionId: 'action_1', digest: 'digest', answer: 'send' },
      'bots.chainHold.answer': { botId: BOT, holdId: 'bhold_1', answer: 'stop', window: 'person' },
      'bots.secrets.share': { botId: BOT, fields: [{ name: 'API_KEY' }], values: ['synthetic-value'], expiry: '1d', window: 'person' },
      'bots.secrets.list': { botId: BOT, window: 'person' },
      'bots.secrets.revoke': { botId: BOT, shareId: 'share-1', window: 'person' },
      'bots.questions.answer': { botId: BOT, questionId: 'q_00000000-0000-0000-0000-000000000000', choice: 'Yes', clientRequestId: 'r-q' },
      'bots.questions.skip': { botId: BOT, questionId: 'q_00000000-0000-0000-0000-000000000000' },
      'bots.personal.pause': { botId: BOT },
      'bots.personal.resume': { botId: BOT },
      'bots.create': { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy', clientRequestId: 'c1' },
      'bots.update': { botId: BOT, name: 'Pip' },
      'bots.reminders.snooze': { botId: BOT, messageId: 'm1', choice: '10m' },
      'bots.chat.react': { botId: BOT, messageId: 'm1', emoji: '👍' },
      'bots.settings.undo': { botId: BOT, messageId: 'm1', window: 'person' },
      'bots.chat.webPicture': { botId: BOT, messageId: 'm1', src: 'https://example.com/a.png' },
      'bots.reminders.cancel': { botId: BOT, reminderId: 'rem_00000000-0000-0000-0000-000000000000' },
      'bots.reminders.restore': { botId: BOT, reminderId: 'rem_00000000-0000-0000-0000-000000000000' },
      'bots.schedules.remove': { botId: BOT, scheduleId: 'daily' },
      'bots.schedules.setPaused': { botId: BOT, scheduleId: 'daily', paused: true },
      'bots.permissions.set': { botId: BOT, permissionId: 'p1', enabled: false },
      'bots.permissions.revoke': { botId: BOT, permissionId: 'p1' },
      'bots.memory.forget': { botId: BOT, id: 'm1' },
      'bots.memory.export': { botId: BOT, dir: tmpdir() },
      'bots.memory.edit': { botId: BOT, id: 'm1', text: 'Call me Sam.' },
      'bots.delete': { botId: BOT },
      'bots.chat.clear': { botId: BOT },
      'bots.memory.wipe': { botId: BOT },
      'bots.reset': { botId: BOT },
      'bots.systemInstructions.get': { botId: BOT, window: 'person' },
      'bots.systemInstructions.set': { botId: BOT, text: 'My own rules.', window: 'person' },
      'bots.sandbox.get': { botId: BOT },
      'bots.sandbox.set': { botId: BOT, sandbox: 'off', window: 'person' },
      'bots.fileAccess.get': { botId: BOT },
      'bots.fileAccess.set': { botId: BOT, change: { remove: 'wholeComputer' }, expectedRevision: 0, window: 'person' },
      'bots.sandbox.install': { botId: BOT, window: 'person' },
      'bots.sandbox.launch': { botId: BOT, launchId: 'rem_1', answer: 'allow_once', expectedRevision: 1, window: 'person' },
      'bots.sandbox.forward': { botId: BOT, change: { close: 'fw1' }, expectedRevision: 1, window: 'person' },
      'bots.model.setCustom': { botId: BOT, name: 'iosdev', pick: null },
      'bots.schedules.add': { botId: BOT, when: { kind: 'interval', minutes: 60 }, prompt: 'Check the servers.' },
      'bots.model.get': { botId: BOT },
      'bots.model.choices': {},
      'bots.model.setSlots': { botId: BOT, slots: { work: null } },
      'bots.model.setImage': { botId: BOT, pick: null },
      'bots.devices.get': { botId: BOT },
    'bots.devices.set': { botId: BOT, access: { mode: 'this_computer' } },
    'bots.browser.control': { botId: BOT, tabId: 'a', op: 'take', epoch: 1, documentVersion: 1 },
    'bots.browser.view': { botId: BOT },
    'bots.browser.get': { botId: BOT },
    'bots.browser.hold': { botId: BOT, viewId: 'v1', request: { op: 'take' } },
    'bots.browser.send': { botId: BOT, viewId: 'v1', holdId: 'hold_1', inputs: [{ seq: 1, skip: true }] },
    'bots.browser.tab': { botId: BOT, viewId: 'v1', request: { op: 'show', tabId: 'a' } },
    'bots.browser.resume': { botId: BOT, viewId: 'v1', holdId: 'hold_1', requestId: 'ask_1' },
    'bots.transfer.prepare': { botId: BOT, transferId: 'trf_12345678' },
    'bots.transfer.read': { botId: BOT, transferId: 'trf_12345678', kind: 'bundle', offset: 0 },
    'bots.transfer.finalize': { botId: BOT, transferId: 'trf_12345678', action: 'abort' },
    'bots.transfer.import': { transferId: 'trf_12345678', op: 'abort' },
  }
  const names = Object.keys(REMOTE_BOT_METHODS) as RemoteBotMethod[]
  /** The rows another device may call at Use; every other remote row needs Full. */
  const USE_ROWS = ['bots.botMessage.send', 'bots.botMessage.news', 'bots.botMessage.outbox', 'bots.botMessage.outboxOutcome', 'bots.botMessage.carry', 'bots.threadMessage.send', 'bots.offers.outcome', 'bots.get', 'bots.chat.list', 'bots.chat.attachment', 'bots.chat.file', 'bots.files.list', 'bots.stage', 'bots.send.open', 'bots.applets.get', 'bots.applets.state.get', 'bots.applets.state.save', 'bots.memory.list', 'bots.chat.send', 'bots.chat.stop', 'bots.work.stop', 'bots.chat.markRead', 'bots.chat.typing', 'bots.chat.heard', 'bots.chat.voiceAnswer', 'bots.questions.answer', 'bots.questions.skip', 'bots.reminders.snooze', 'bots.chat.react', 'bots.settings.undo', 'bots.chat.webPicture', 'bots.actions.answer', 'bots.chainHold.answer', 'bots.secrets.share', 'bots.secrets.list', 'bots.secrets.revoke', 'bots.browser.view', 'bots.browser.get']
  /** Methods over a port that counts every read, for a device at `level`. */
  const counted = (level: BotLevel) => {
    const seen = { reads: 0 }
    const port = new Proxy({}, { get: () => () => { seen.reads++; return {} } }) as RemoteBotsPort
    return { seen, methods: remoteBotMethods({ bots: () => port, reach: { level: () => level, canReach: () => true } }) }
  }
  /** The gate's refusal of `name`, at every way in: a new call, its run, and its saved result's lookup. */
  const gateRefusals = async (methods: RpcMethod[], name: RemoteBotMethod): Promise<unknown[]> => {
    const method = methods.find((entry) => entry.method === name)!
    const reasons: unknown[] = []
    const reason = (error: unknown) => (error as NetError).details && ((error as NetError).details as { reason?: unknown }).reason
    await call(methods, name, params[name]).catch((error) => reasons.push(reason(error)))
    // The handler refuses too, for a call admitted just before the level went down.
    await Promise.resolve().then(() => method.handle(params[name], context)).catch((error) => reasons.push(reason(error)))
    try {
      method.authorizeResult!('exec-1', context.caller)
    } catch (error) {
      reasons.push(reason(error))
    }
    return reasons
  }

  it('Off: every method refuses before it reads anything', async () => {
    const { seen, methods } = counted('off')
    for (const name of names) {
      const error = await refused(() => call(methods, name, params[name]))
      expect(error).toMatchObject({ code: 'forbidden', details: { reason: 'bots_off' } })
      expect(await gateRefusals(methods, name), name).toEqual(['bots_off', 'bots_off', 'bots_off'])
    }
    expect(seen.reads).toBe(0)
  })

  it('Use: chat, answers, stop and reading pass; every other row refuses with its own reason before it reads anything', async () => {
    const { seen, methods } = counted('use')
    for (const name of names.filter((item) => !USE_ROWS.includes(item))) {
      const error = await refused(() => call(methods, name, params[name]))
      expect(error, name).toMatchObject({ code: 'forbidden', details: { reason: 'bots_full_needed' } })
      expect(await gateRefusals(methods, name), name).toEqual(['bots_full_needed', 'bots_full_needed', 'bots_full_needed'])
    }
    expect(seen.reads).toBe(0)
    for (const name of USE_ROWS as RemoteBotMethod[]) {
      // Past the gate the fake port answers nonsense, so a call may still fail, but never on the device's level.
      for (const reason of await gateRefusals(methods, name)) expect(String(reason), name).not.toMatch(/^bots_/)
    }
    expect(seen.reads).toBeGreaterThan(0)
  })

  it('Full: no row is refused for the level', async () => {
    const { methods } = counted('full')
    for (const name of names) for (const reason of await gateRefusals(methods, name)) expect(String(reason), name).not.toMatch(/^bots_/)
  })

  it('reads the level on every call, so a lowered level applies to the next request', async () => {
    let level: BotLevel = 'full'
    const port = new Proxy({}, { get: () => () => ({}) }) as RemoteBotsPort
    const methods = remoteBotMethods({ bots: () => port, reach: { level: () => level, canReach: () => true } })
    const pause = methods.find((entry) => entry.method === 'bots.personal.pause')!
    pause.authorize!(params['bots.personal.pause'], context)
    level = 'use'
    await expect(Promise.resolve().then(() => pause.handle(params['bots.personal.pause'], context))).rejects.toMatchObject({ details: { reason: 'bots_full_needed' } })
  })

  it("a kept command's card answered where it is no longer kept is a plain refusal, never an uncertain outcome", async () => {
    const gone = Object.assign(new Error('This command is no longer waiting.'), { code: 'launch_gone' })
    const port = new Proxy({}, { get: (_target, key) => (key === 'sandboxLaunch' ? () => Promise.reject(gone) : key === 'then' ? undefined : () => ({})) }) as RemoteBotsPort
    const methods = remoteBotMethods({ bots: () => port, reach: { level: () => 'full', canReach: () => true } })
    await expect(call(methods, 'bots.sandbox.launch', params['bots.sandbox.launch'])).rejects.toMatchObject({ code: 'conflict', details: { reason: 'launch_gone' } })
  })
})

describe('Full bot access never widens thread access', () => {
  let f: BotFixture
  let botId: string
  beforeEach(async () => {
    f = botFixture()
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
  })
  afterEach(() => f.close())
  const at = (level: BotLevel, limit: PermissionMode) =>
    remoteBotMethods({ bots: () => f.bots.service, deviceLimit: () => limit, reach: { level: () => level, canReach: () => true } })

  it('a Full device whose thread ceiling is below Full access cannot Allow "use your threads"; a Use device answers no ask', async () => {
    await f.bots.service.chatSend({ botId, text: 'Start a thread', clientRequestId: 'ceiling-1' })
    const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
    const { payload, prepared } = await start(f, activation.id)
    prepared.authority.escalate!({ permission: { tool: 'threads' }, reason: 'You asked me to start one.' })
    await finish(f, payload, 'completed', { text: 'May I?' })
    const card = chatOf(f, botId).at(-1)!.ask!
    const allow = { botId, askId: card.askId, answer: 'allow' }
    expect(await refused(() => call(at('full', 'auto'), 'bots.asks.answer', allow))).toMatchObject({ code: 'forbidden', message: 'Allow this on the computer.' })
    expect(await refused(() => call(at('use', 'full'), 'bots.asks.answer', allow))).toMatchObject({ details: { reason: 'bots_full_needed' } })
    expect(f.store.activeGrant(botId)!.manifest.appTools).not.toContain('threads')
    const answered = (await call(at('full', 'full'), 'bots.asks.answer', allow)) as { message: BotChatMessage }
    expect(answered.message.ask).toMatchObject({ askId: card.askId, status: 'allowed' })
  })
})

describe('files and About from another device', () => {
  let f: BotFixture
  let botId: string
  let methods: RpcMethod[]
  let dir: string
  beforeEach(async () => {
    f = botFixture()
    botId = (await createBot(f, { name: 'Penny', reply: 'Hello.' })).botId
    methods = remoteBotMethods({ bots: () => f.bots.service })
    dir = mkdtempSync(join(tmpdir(), 'remote-bot-files-'))
  })
  afterEach(() => {
    f.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const png = (size: number): Buffer => {
    const data = Buffer.alloc(size, 7)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
    return data
  }
  const sendWith = async (files: Array<{ name: string; data: Buffer }>): Promise<BotChatMessage> => {
    const attachments = files.map((file) => {
      const path = join(dir, file.name)
      writeFileSync(path, file.data)
      return { name: file.name, path }
    })
    const { message } = await f.bots.service.chatSend({ botId, text: 'Look', attachments, clientRequestId: `img-${files.length}-${files[0]!.name}` })
    return message
  }

  type FilePage = { name: string; mime: string; size: number; offset: number; dataB64: string; image?: true }
  /** Reads a whole file of the bot's files folder the way another device does, a page at a time. */
  const readFile = async (path: string, from = methods, id = botId): Promise<{ first: FilePage; data: Buffer; pages: number }> => {
    const parts: Buffer[] = []
    let first: FilePage | undefined
    for (let offset = 0; ;) {
      const page = (await call(from, 'bots.chat.file', { botId: id, path, ...(offset ? { offset } : {}) })) as FilePage
      first ??= page
      expect(page.offset).toBe(offset)
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(63 * 1024)
      const bytes = Buffer.from(page.dataB64, 'base64')
      parts.push(bytes)
      offset += bytes.length
      if (offset >= page.size) break
    }
    return { first: first!, data: Buffer.concat(parts), pages: parts.length }
  }

  const expectNoPathLeak = (value: unknown, folder: string): void => {
    const serialized = JSON.stringify(value)
    expect(serialized).not.toContain(folder)
    expect(serialized).not.toContain(JSON.stringify(folder).slice(1, -1))
  }

  describe('files from another device', () => {
    const PHONE = { caller: { node: 'phone', user: 'u' } } as unknown as RpcContext
    const TABLET = { caller: { node: 'tablet', user: 'u' } } as unknown as RpcContext
    let staging: BotStaging
    let staged: RpcMethod[]
    beforeEach(() => {
      staging = new BotStaging({ folder: join(dir, 'staging'), limits: { callerFiles: 3, callerBytes: 200 * 1024 } })
      staged = remoteBotMethods({ bots: () => f.bots.service, staging })
    })
    afterEach(async () => {
      staging.close()
      await staging.settled()
    })

    /** Sends `data` a part at a time; answers its staged id. */
    const stage = async (data: Buffer, name = 'pic.png', caller = PHONE, id = botId): Promise<string> => {
      let stageId: string | undefined
      for (let offset = 0; offset < data.length;) {
        const part = data.subarray(offset, offset + 32 * 1024)
        const reply = (await call(staged, 'bots.stage', {
          botId: id, clientRequestId: `s-${offset}`, offset, dataB64: part.toString('base64'),
          ...(stageId ? { stage: stageId } : { name, size: data.length })
        }, caller)) as { stage: string; received: number }
        expect(reply.received).toBe(offset + part.length)
        stageId = reply.stage
        offset += part.length
      }
      return stageId!
    }

    it('a staged picture becomes the message\'s file in the bot\'s folder, read back the same', async () => {
      const data = png(70 * 1024)
      const id = await stage(data)
      expect(staging.count()).toBe(1)
      const { message } = (await call(staged, 'bots.chat.send', { botId, text: '', clientRequestId: 'with-pic', staged: [id] }, PHONE)) as { message: { attachments: Array<{ name: string; path: string; image?: true }> } }
      expect(message.attachments).toEqual([{ name: 'pic.png', mime: 'image/png', image: true, path: expect.stringMatching(/^attachments\/.+\/pic\.png$/) }])
      expect(readFileSync(join(f.bots.service.filesFolderOf(botId), message.attachments[0]!.path)).equals(data)).toBe(true)
      expect((await readFile(message.attachments[0]!.path, staged)).data.equals(data)).toBe(true)
      // Used once: the staged copy is gone, and naming it again is refused.
      expect(staging.count()).toBe(0)
      expect(await refused(() => call(staged, 'bots.chat.send', { botId, text: 'Again', clientRequestId: 'again', staged: [id] }, PHONE))).toMatchObject({ code: 'stream_unknown', details: { reason: 'stage_not_found' } })
    })

    it('takes an SVG from a phone, by its name or only by its bytes, as a file in the bot\'s folder that is never sent back', async () => {
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')
      // Named SVG; SVG bytes under a picture's name; SVG behind a comment longer than the first part.
      const sent: Array<[string, Buffer]> = [
        ['drawing.svg', svg],
        ['notes.png', svg],
        ['notes.txt', Buffer.from(`<!--${'x'.repeat(40 * 1024)}-->${svg.toString()}`)]
      ]
      const ids: string[] = []
      for (const [name, data] of sent) ids.push(await stage(data, name))
      const { message } = (await call(staged, 'bots.chat.send', { botId, text: 'Drawings', clientRequestId: 'with-svg', staged: ids }, PHONE)) as { message: { attachments: Array<{ name: string; path: string }> } }
      expect(message.attachments.map((file) => file.name)).toEqual(sent.map(([name]) => name))
      const folder = f.bots.service.filesFolderOf(botId)
      for (const [index, file] of message.attachments.entries()) {
        expect(readFileSync(join(folder, file.path)).equals(sent[index]![1])).toBe(true)
        // The bot has it; no device is sent its bytes.
        expect(await refused(() => call(staged, 'bots.chat.file', { botId, path: file.path }, PHONE))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
      }
      expect(staging.count()).toBe(0)
    })
  })

})

function fakeTimers(timeouts: Array<() => void>) {
  return {
    setTimeout: (run: () => void) => timeouts.push(run),
    clearTimeout: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined
  }
}

function listsServices(bots: unknown): ListsServices {
  return {
    threads: Object.assign(new EventEmitter(), { listAllThreads: () => [] }),
    projects: { listProjects: () => [] },
    orchestrator: Object.assign(new EventEmitter(), { getTurnState: () => undefined }),
    threadRuntimes: Object.assign(new EventEmitter(), { knownActivity: () => undefined }),
    questions: new EventEmitter(),
    events: new EventEmitter(),
    personalBots: bots
  } as unknown as ListsServices
}

describe('a live browser on the phone', () => {
  const page = (id: string, threadId: string) => ({
    id, threadId, title: 'Page', url: 'https://example.org/private', loading: false, canGoBack: false, canGoForward: false, documentVersion: 5
  })
  function viewer(level: 'use' | 'full' = 'use') {
    const input = vi.fn()
    let allowed = true
    const capture = vi.fn(async (threadId: string, tabId: string) => ({
      tabId, threadId, width: 800, height: 600, mimeType: 'image/jpeg' as const, documentVersion: 5, data: 'A'.repeat(90_000)
    }))
    const methods = remoteBotMethods({
      bots: () => ({ get: () => ({ summary: { id: BOT } }) } as unknown as RemoteBotsPort),
      reach: { level: () => level, canReach: () => allowed, isPhone: () => true },
      browser: {
        controls: new TabControls(),
        input,
        list: async () => [page('a', 'home'), page('b', 'run'), page('c', 'independent')],
        owns: (botId, threadId) => botId === BOT && ['home', 'run'].includes(threadId),
        capture
      }
    })
    const view = (tabId?: string, progress = vi.fn()) => call(methods, 'bots.browser.view',
      { botId: BOT, ...(tabId ? { tabId } : {}) }, { ...context, signal: new AbortController().signal, progress })
    return { methods, input, view, capture, revoke: () => { allowed = false } }
  }

  it('shows only owned tabs and sends a bounded picture in order without URLs or thread ids', async () => {
    const { view, capture } = viewer()
    const progress = vi.fn()
    const tabs = [{ id: 'a', title: 'Page' }, { id: 'b', title: 'Page' }]
    expect(await view(undefined, progress)).toEqual({ tabs, frame: {
      tabId: 'b', width: 800, height: 600, mimeType: 'image/jpeg', documentVersion: 5, parts: 3
    } })
    expect(progress.mock.calls.map(([v]) => v.part)).toEqual([0, 1, 2])
    expect(progress.mock.calls.map(([v]) => v.data).join('')).toBe('A'.repeat(90_000))
    expect(await view('c')).toEqual({ tabs })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(await view('a')).toMatchObject({ frame: { tabId: 'a' } })
  })

  it('cancels pending input only on the tab another connection takes over', async () => {
    const { methods, input } = viewer('full')
    const device = () => ({ ...context, signal: new AbortController().signal,
      connection: new AbortController().signal, progress: vi.fn() })
    const phone = device()
    const laptop = device()
    const take = async (caller: RpcContext, tabId: string) => {
      const view = await call(methods, 'bots.browser.view', { botId: BOT, tabId }, caller) as
        { frame: { control: { epoch: number } } }
      const result = await call(methods, 'bots.browser.control', {
        botId: BOT, tabId, op: 'take', epoch: view.frame.control.epoch, documentVersion: 5
      }, caller) as { epoch: number }
      return result.epoch
    }
    const type = (caller: RpcContext, tabId: string, epoch: number) => call(methods, 'bots.browser.control', {
      botId: BOT, tabId, op: 'input', epoch, documentVersion: 5, input: { kind: 'text', text: 'draft' }
    }, caller)
    const a = await take(phone, 'a')
    const b = await take(laptop, 'b')
    input.mockImplementationOnce((_thread, _tab, _version, _input, signal: AbortSignal) =>
      new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })))
    const pending = expect(type(phone, 'a', a)).rejects.toMatchObject({ code: 'conflict' })
    await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
    await expect(type(laptop, 'b', b)).resolves.toEqual({ held: true, epoch: b })
    const next = await take(laptop, 'a')
    await pending
    await expect(type(phone, 'a', next)).rejects.toMatchObject({ code: 'conflict' })
    await expect(type(laptop, 'a', next)).resolves.toEqual({ held: true, epoch: next })
    expect(input).toHaveBeenCalledTimes(3)
  })

  it('lets a viewer retry a busy capture without sending partial data', async () => {
    const { view, capture } = viewer()
    const progress = vi.fn()
    capture.mockRejectedValueOnce(new BrowserHostTransportError('busy', 'Input in progress'))
    await expect(view('b', progress)).rejects.toMatchObject({ code: 'rate_limited' })
    expect(progress).not.toHaveBeenCalled()
    await expect(view('b')).resolves.toMatchObject({ frame: { tabId: 'b' } })
  })

  it('stops sending immediately if the device loses access mid-picture', async () => {
    const { view, revoke } = viewer()
    const progress = vi.fn(revoke)
    await expect(view('b', progress)).rejects.toMatchObject({ code: 'stream_unknown' })
    expect(progress).toHaveBeenCalledTimes(1)
  })
})

// What waits on the owner comes with another device's newest page (`open`), whatever its age, so its needs-you slot
// shows it; one the page itself keeps comes once, in the page.
it('a page cut to fit one reply keeps every open item, each once', () => {
  const row = (seq: number, over: Partial<BotChatMessage> = {}): BotChatMessage => ({ seq, id: `m${seq}`, at: '2026-12-01T09:00:00.000Z', author: 'bot', kind: 'text', text: 'x'.repeat(2000), chips: [], ...over })
  const ask = row(1, { ask: { askId: 'k1', title: 'use the browser', note: '', status: 'open' } })
  const asking = row(80, { question: { questionId: 'q_1', choices: [{ label: 'Yes' }], other: true, status: 'open' } })
  const page = fittedBotPage({ messages: [...Array.from({ length: 49 }, (_, index) => row(index + 31)), asking], open: [ask, asking] }, BOT, undefined)
  expect(page.messages.length).toBeLessThan(50)
  expect(page.messages.at(-1)?.id).toBe('m80')
  expect(page.open?.map((message) => message.id)).toEqual(['m1'])
})
