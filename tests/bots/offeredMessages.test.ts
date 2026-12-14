/**
 * Offered messages (issue #2490): while the owner chats from the PC with a bot of the Mac, that bot offers a message for
 * a bot of the PC (`bot_offer`), and the owner sends it from the PC, where the PC keeps it. Two real bot engines and
 * `bots.db`s, one per computer: the Mac's real gate (`remoteBotMethods`) and the PC's real router (`BotRouter`), whose
 * calls to the Mac go one way only, the PC calling. The PC's copy of the Mac bot's chat is what its stream carries to
 * the PC (`fittedBotPage` for the PC as reader).
 *
 * Rows:
 * - on the Mac: an offer only from a chat turn the owner's message from the PC started, the PC having said it takes
 *   offers; any other turn, a computer that takes none (an older PC, or the Mac's own window), a device that lost the
 *   bot, too many in a turn, or words too long are refused with nothing kept; a retry is the same offer
 * - each device's copy of the offer: only the PC's says it is the PC's, and none names a device
 * - on the PC: Send by a person at a window keeps the exact words once, as outside text, starting no turn; a repeat is
 *   the same message; the command line, another computer, a forged or changed offer, another device's offer, a bot made
 *   private or gone, a blocked computer and the hour's limit are each refused with nothing kept; an offer the copy lacks
 *   is read from the Mac, or refused while the Mac is offline; a second Send while one reads it is busy
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { BotRouter, offeredRowId } from '../../src/mms/bridge/routed/BotRouter'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { fittedBotPage, remoteBotMessage, remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import { BotOfferAccessStore } from '../../src/mms/bots/definitions/BotOfferAccessStore'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { MAX_OFFERS_KEPT_PER_HOUR, MAX_OFFERS_PER_TURN, OFFERED_ROW_PREFIX, type BotOfferCard } from '../../src/shared/bots/personal/offers'
import { qualifyId } from '../../src/shared/threadRef'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

interface Computer {
  node: NodeId
  f: BotFixture
  methods: RpcMethod[]
}

let mac: Computer
let pc: Computer
let loki: string
let alpha: string
let beta: string
let offers: BotOfferAccessStore
/** What the PC's router learns of the Mac's `bots.chat.send` (`net.info`). */
let macSendVersion: number
/** Whether the Mac reaches its device here: null once the PC no longer reaches Loki there. */
let pcLimitOnMac: 'accept_edits' | null
/** The PC's side: whether it lists Loki, reaches the Mac, blocked it, and its copy of Loki's chat. */
let listed: boolean
let macOnline: boolean
let blocked: Set<string>
let copy: () => unknown[]
let router: BotRouter
const macCalls: string[] = []
/** The Mac's bots whose "Messages from other computers' bots" switch is on: the owner's tags of other computers' bots wait in their outbox. */
const macOpen = new Set<string>()

function computer(options: Parameters<typeof botFixture>[0] = {}): Computer {
  const c = { node: newId('node') as NodeId } as Computer
  c.f = botFixture(options)
  c.methods = remoteBotMethods({ bots: () => c.f.bots.service, deviceLimit: () => 'accept_edits', reach: { level: () => 'use', canReach: () => true } })
  return c
}

/** A call from the PC to the Mac, as the Mac's dispatcher runs a new one. */
async function callMac(name: string, params: Record<string, unknown>): Promise<unknown> {
  macCalls.push(name)
  if (!macOnline) throw translateNetError(new NetError('peer_offline'), { node: mac.node, name: 'Mac mini' }, name) ?? new NetError('peer_offline')
  const context = { caller: { node: pc.node, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  const method = mac.methods.find((entry) => entry.method === name)
  if (!method) throw new NetError('forbidden')
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, context)
  await method.authorizeNew?.(valid, context)
  return method.handle(valid, context)
}

/** The PC's copy of Loki's chat, as its stream carries it to the PC. */
const streamCopy = (): unknown[] => fittedBotPage(mac.f.bots.service.chatList(loki, { limit: 100 }), loki, pc.node).messages

const window = { connection: { clientType: 'gui', id: 'w1' } } as unknown as HandlerContext
const cli = { connection: { clientType: 'cli', id: 'c1' } } as unknown as HandlerContext
const otherComputer = { connection: { clientType: 'bridge', id: 'bridge:n', bridgeCaller: { node: 'n', user: 'u' } } } as unknown as HandlerContext

beforeEach(async () => {
  macSendVersion = 3
  pcLimitOnMac = 'accept_edits'
  listed = true
  macOnline = true
  blocked = new Set()
  copy = streamCopy
  macCalls.length = 0
  macOpen.clear()
  mac = computer({ deviceLimit: () => pcLimitOnMac, deviceName: (node) => (node === pc?.node ? 'ANIMATRIX' : undefined), offerAccess: { open: (botId: string) => macOpen.has(botId) } as never })
  pc = { node: newId('node') as NodeId } as Computer
  offers = new BotOfferAccessStore(join(mac.f.base, 'pc-bots'))
  pc.f = botFixture({ offerAccess: offers })
  await mac.f.bots.reconcileOnStartup()
  await pc.f.bots.reconcileOnStartup()
  loki = (await createBot(mac.f, { name: 'Loki', description: 'Watch the Mac builds.', reply: 'Hello.' })).botId
  alpha = (await createBot(pc.f, { name: 'Alpha', description: 'Keep track of bugs.', reply: 'Hello.' })).botId
  beta = (await createBot(pc.f, { name: 'Beta', description: 'Plan the week.', reply: 'Hello.' })).botId
  router = new BotRouter({
    client: { callBot: (_node: NodeId, method: string, params: Record<string, unknown>) => callMac(method, params), botVersions: async () => ({ 'bots.chat.send': macSendVersion }) } as never,
    registry: {
      row: (node: NodeId, botId: string) => (listed && node === mac.node && botId === loki ? { name: 'Loki', node, botId } : undefined),
      rows: () => [],
      onChange: () => () => undefined,
      chats: { open: vi.fn(), messages: () => copy() }
    } as never,
    localBots: () => pc.f.bots.service,
    online: () => macOnline,
    name: () => 'Mac mini',
    self: () => pc.node,
    enabled: () => true,
    emit: () => undefined,
    blocked: (node) => blocked.has(node),
    // The two computers share one clock: the Mac's fixture's.
    now: () => mac.f.clock.now
  })
})
afterEach(() => {
  mac.f.close()
  pc.f.close()
})

/** One of Loki's tools, called from its running turn as its runtime would. */
async function tool(prepared: PreparedBotTurn, threadId: string, name: string, args: Record<string, unknown>, toolCallId = `call-${Math.random()}`): Promise<{ text: string; isError?: boolean }> {
  const tools = new Map(botTools(() => ({ host: mac.f.bots.tools })).map((entry) => [entry.name, entry]))
  const ctx = { caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId, bot: prepared.authority }, toolCallId, signal: new AbortController().signal, transport: 'mcp' } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

/** The owner writes to Loki from a window of the PC, through its router; Loki's chat turn that message started, running. */
async function ownerFromPc(text: string, id: string) {
  await router.dispatch(window, 'bots.chat.send', { botId: qualifyId(mac.node, loki), text, clientRequestId: id })
  await flush()
  const activation = mac.f.store.laneActivations(loki, 'chat', ['running'])[0]!
  return { activation, ...(await start(mac.f, activation.id)) }
}

const offerRows = (): BotChatMessage[] => chatOf(mac.f, loki).filter((message) => message.id.startsWith('bm_offer_'))
const offerOf = (row: { cards?: unknown[] }) => row.cards!.find((card) => (card as { type?: string }).type === 'offer') as BotOfferCard
const keptOnPc = (botId: string) => chatOf(pc.f, botId).filter((message) => message.id.startsWith(OFFERED_ROW_PREFIX))

/** Loki offers `message` in a turn the owner started from the PC; the row as the PC's copy has it. */
async function offered(message = 'The Mac build fails on the login page.', to = 'Alpha') {
  const turn = await ownerFromPc('If the build breaks, tell Alpha.', `m-${Math.random()}`)
  const answer = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message, to })
  expect(answer.isError, answer.text).toBeFalsy()
  const row = (streamCopy() as BotChatMessage[]).filter((entry) => entry.id.startsWith('bm_offer_')).at(-1)!
  return { turn, row, card: offerOf(row) }
}

const send = (ctx: HandlerContext, row: BotChatMessage, card: BotOfferCard, to: string, message = card.message) =>
  router.offerSend(ctx, { botId: qualifyId(mac.node, loki), messageId: row.id, seq: row.seq, offerId: card.offerId, message, to })

describe('a bot of the Mac offers a message for a bot of the PC', () => {
  it('from a chat turn the owner started on the PC: kept in its own chat, for the PC alone, and the same offer on a retry', async () => {
    const turn = await ownerFromPc('If the build breaks, tell Alpha.', 'm1')
    // The PC's router said with the owner's message that the PC takes offers; the Mac kept it on that turn alone.
    expect(turn.activation.trigger).toMatchObject({ kind: 'manual', owner: { node: pc.node, offers: 1 } })
    const answer = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'The Mac build fails on the login page.', to: '  Ops   boss ' }, 'call-1')
    expect(JSON.parse(answer.text)).toMatchObject({ status: 'offered', computer: 'ANIMATRIX' })
    const again = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'The Mac build fails on the login page.', to: '  Ops   boss ' }, 'call-1')
    expect(JSON.parse(again.text)).toMatchObject({ status: 'offered', replayed: true })
    const rows = offerRows()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ author: 'bot', kind: 'notice', activationId: turn.activation.id })
    // The name as the bot gave it, its spaces folded: a hint for the PC's pick, which chooses nothing.
    expect(offerOf(rows[0]!)).toMatchObject({ type: 'offer', message: 'The Mac build fails on the login page.', to: 'Ops boss', computer: 'ANIMATRIX', node: pc.node })

    // Each device's copy: the PC's says it is the PC's; another device's and a stream every device reads say nothing of it.
    const asPc = offerOf(remoteBotMessage(rows[0]!, loki, pc.node))
    expect(asPc).toMatchObject({ forYou: true })
    expect(asPc).not.toHaveProperty('node')
    for (const reader of [newId('node'), undefined]) {
      const card = offerOf(remoteBotMessage(rows[0]!, loki, reader))
      expect(card).not.toHaveProperty('forYou')
      expect(card).not.toHaveProperty('node')
    }
    // Nothing went to the PC: the Mac only answered the PC's calls.
    expect(macCalls).toEqual(['bots.chat.send'])
  })

  it('never from the Mac\'s own window, a PC from before offers, a device that lost the bot or another bot\'s message', async () => {
    // The owner wrote on the Mac itself: there is no other computer to offer it to.
    await mac.f.bots.service.chatSend({ botId: loki, text: 'Tell Alpha.', clientRequestId: 'here-1' })
    const here = mac.f.store.laneActivations(loki, 'chat', ['running'])[0]!
    const started = await start(mac.f, here.id)
    expect(await tool(started.prepared, started.payload.threadId, 'bot_offer', { message: 'Hi' })).toMatchObject({ isError: true, text: expect.stringContaining("didn't write this from another of their computers") })
    await finish(mac.f, started.payload, 'completed', { text: 'ok' })

    // A Mac from before offers is never told: its PC's message says nothing, and a turn it starts can't offer.
    macSendVersion = 2
    const older = await ownerFromPc('Tell Alpha.', 'old-1')
    expect(older.activation.trigger).not.toMatchObject({ owner: { offers: 1 } })
    expect(await tool(older.prepared, older.payload.threadId, 'bot_offer', { message: 'Hi' })).toMatchObject({ isError: true, text: expect.stringContaining("can't take offered messages") })
    await finish(mac.f, older.payload, 'completed', { text: 'ok' })

    // The PC no longer reaches Loki on the Mac: nothing is offered to it.
    macSendVersion = 3
    const lost = await ownerFromPc('Tell Alpha.', 'lost-1')
    pcLimitOnMac = null
    expect(await tool(lost.prepared, lost.payload.threadId, 'bot_offer', { message: 'Hi' })).toMatchObject({ isError: true, text: expect.stringContaining('can no longer reach me') })
    pcLimitOnMac = 'accept_edits'
    await finish(mac.f, lost.payload, 'completed', { text: 'ok' })

    // A bot of the PC messaged Loki: that turn is the PC's device's, but no person started it, so it offers nothing back.
    await callMac('bots.botMessage.send', { botId: loki, from: { botId: alpha, name: 'Alpha', chain: 1 }, message: 'Bug 12 is logged.', clientRequestId: '00000000-0000-4000-8000-000000000009' })
    await flush()
    const fromBot = mac.f.store.laneActivations(loki, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
    expect(fromBot.trigger).toMatchObject({ owner: { node: pc.node } })
    const got = await start(mac.f, fromBot.id)
    expect(await tool(got.prepared, got.payload.threadId, 'bot_offer', { message: 'Thanks.' })).toMatchObject({ isError: true })
    expect(offerRows()).toEqual([])
  })

  it(`at most ${MAX_OFFERS_PER_TURN} in a turn, each within its size; nothing kept for one refused`, async () => {
    const turn = await ownerFromPc('Tell Alpha a few things.', 'm1')
    expect(await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'x'.repeat(2_001) })).toMatchObject({ isError: true, text: expect.stringContaining('at most 2000 characters') })
    // Within the characters, not the bytes it is kept in: every character escaped.
    expect(await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: '\u0001'.repeat(1_100) })).toMatchObject({ isError: true, text: expect.stringContaining('KB') })
    for (let n = 0; n < MAX_OFFERS_PER_TURN; n++) expect((await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: `Note ${n}` })).isError).toBeFalsy()
    expect(await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'One more.' })).toMatchObject({ isError: true, text: expect.stringContaining(`${MAX_OFFERS_PER_TURN} messages in this turn`) })
    expect(offerRows()).toHaveLength(MAX_OFFERS_PER_TURN)
  })

  // The owner, on the PC, tagged a bot of a third computer with the `@` list's chip (`<node>:<botId>`, no bot of the Mac):
  // an offer to the PC's bots is never made for it. Rows:
  // - Loki's switch on, so the tag waits in its outbox: the chip's name as given, and in another case and spacing, is
  //   told to add to it with thread_send
  // - the switch off, so the tag was not kept: told plainly it can't be reached, with no thread_send
  // - a bot of the Mac with that name (thread_send would reach it, not the tagged one): no thread_send
  // - a bot of the PC the message names without a chip, and a typed `@Name` with no chip: offered as before
  // - a retry of an offer made before a chip of that name joined the turn: the same offer
  const tagText = (third: string) => `ask [@Ops](mousse://bot/${third}:bot-0123456789ab) about the SSD, and tell Alpha. Also @Gamma.`
  const offerFor = async (text: string, id: string, to: string) => {
    const turn = await ownerFromPc(text, id)
    const answer = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'Check the main SSD.', to })
    await finish(mac.f, turn.payload, 'completed', { text: 'ok' })
    return answer
  }

  it('never for a bot the owner tagged on a third computer: thread_send when the tag waits for it, plain words when it can\'t go', async () => {
    const text = tagText(newId('node'))
    macOpen.add(loki)
    for (const to of ['Ops', '  ops  ']) {
      const answer = await offerFor(text, `tag-${to.length}`, to)
      expect(answer.isError).toBe(true)
      expect(answer.text).toContain('goes to Ops there by itself')
      expect(answer.text).toContain('thread_send to bot:Ops')
      expect(answer.text).toContain('Nothing was offered')
    }

    macOpen.delete(loki)
    const closed = await offerFor(text, 'tag-closed', 'Ops')
    expect(closed.isError).toBe(true)
    expect(closed.text).toContain("Ops can't be reached from here")
    expect(closed.text).not.toContain('thread_send')

    macOpen.add(loki)
    await createBot(mac.f, { name: 'Ops', description: 'Runs the Mac.', reply: 'Hello.' })
    const sameName = await offerFor(text, 'tag-same-name', 'Ops')
    expect(sameName.isError).toBe(true)
    expect(sameName.text).toContain('goes to Ops there by itself')
    expect(sameName.text).not.toContain('thread_send')
    expect(offerRows()).toEqual([])

    const turn = await ownerFromPc(text, 'tag-alpha')
    for (const to of ['Alpha', 'Gamma']) {
      const answer = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'Bug 12 again.', to })
      expect(answer.isError, answer.text).toBeFalsy()
    }
    expect(offerRows().map((row) => offerOf(row).to)).toEqual(['Alpha', 'Gamma'])
  })

  it('a retry of an offer made before the owner tagged that name on a third computer is the same offer', async () => {
    macOpen.add(loki)
    const turn = await ownerFromPc('Tell Ops about the SSD.', 'retry-1')
    const first = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'Check the main SSD.', to: 'Ops' }, 'call-retry')
    expect(first.isError, first.text).toBeFalsy()
    // The owner writes again while the turn runs: the message joins it, with a chip of Ops on a third computer.
    await router.dispatch(window, 'bots.chat.send', { botId: qualifyId(mac.node, loki), text: tagText(newId('node')), clientRequestId: 'retry-2' })
    await flush()
    expect((await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'Another note.', to: 'Ops' })).text).toContain('goes to Ops there by itself')
    const again = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message: 'Check the main SSD.', to: 'Ops' }, 'call-retry')
    expect(JSON.parse(again.text)).toMatchObject({ status: 'offered', replayed: true })
    expect(offerRows()).toHaveLength(1)
  })

  it('a bot moved to another computer takes its offers with no device: there they wait for no Send', async () => {
    const { turn, card } = await offered()
    await finish(mac.f, turn.payload, 'completed', { text: 'Offered.' })
    const transferId = 'trf_offercards1'
    await mac.f.bots.service.transferPrepare(loki, transferId)
    const parts: Buffer[] = []
    for (let offset = 0; ;) {
      const chunk = mac.f.bots.service.transferRead(loki, transferId, 'bundle', undefined, offset)
      parts.push(Buffer.from(chunk.dataB64, 'base64'))
      if (chunk.done) break
      offset = chunk.offset + Buffer.from(chunk.dataB64, 'base64').length
    }
    const bundle = JSON.parse(Buffer.concat(parts).toString('utf8')) as { messages: Array<{ id: string; cards: BotOfferCard[] | null }> }
    const moved = bundle.messages.find((message) => message.id === `bm_offer_${card.offerId}`)!.cards![0]!
    expect(moved).toMatchObject({ type: 'offer', offerId: card.offerId, message: card.message, computer: 'ANIMATRIX' })
    expect(moved).not.toHaveProperty('node')
    await mac.f.bots.service.transferFinalize(loki, transferId, 'abort')
  })
})

describe('the owner sends an offered message from the PC', () => {
  it('a person at a window keeps the exact words once in the bot picked, as outside text, and no turn starts', async () => {
    const { row, card } = await offered('Build 412 fails:\n  login page, step 3.')
    const turnsBefore = pc.f.store.listActivations(alpha).length
    const done = await send(window, row, card, alpha)
    expect(done).toMatchObject({ state: 'delivered', delivered: { to: { botId: alpha, name: 'Alpha' } } })
    expect(done).not.toHaveProperty('replayed')
    const kept = keptOnPc(alpha)
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ id: offeredRowId(mac.node, loki, card.offerId), author: 'bot', kind: 'notice', text: '**Message from your bot Loki on Mac mini**, sent by you\n\n> Build 412 fails:\n>   login page, step 3.' })
    // The bot's memory keeps it as from outside, and nothing runs.
    expect(pc.f.journal.find((entry) => entry.sourceKey === `bm:${kept[0]!.id}`)).toMatchObject({ external: true, who: 'tool' })
    expect(pc.f.store.listActivations(alpha)).toHaveLength(turnsBefore)

    // Again, from this window or another: the same message. To another bot: refused, naming where it went.
    expect(await send(window, row, card, alpha)).toMatchObject({ state: 'delivered', replayed: true })
    await expect(send(window, row, card, beta)).rejects.toMatchObject({ code: 'offer_sent', details: { to: { botId: alpha, name: 'Alpha' } } })
    expect(keptOnPc(alpha)).toHaveLength(1)
    expect(keptOnPc(beta)).toEqual([])
    // Alpha's chat cleared, and even Alpha deleted: still sent once, never again to Alpha or to another bot.
    await pc.f.bots.service.chatClear(alpha)
    expect(keptOnPc(alpha)).toEqual([])
    expect(await send(window, row, card, alpha)).toMatchObject({ state: 'delivered', replayed: true })
    await pc.f.bots.service.delete(alpha)
    await expect(send(window, row, card, beta)).rejects.toMatchObject({ code: 'offer_sent' })
    expect(keptOnPc(beta)).toEqual([])
    // Where it stands, read here alone.
    macCalls.length = 0
    macOnline = false
    expect(router.offerState(window, { botId: qualifyId(mac.node, loki), offerIds: [card.offerId] })).toMatchObject({ delivered: { [card.offerId]: { to: { botId: alpha } } } })
    expect(macCalls).toEqual([])
  })

  it.each([
    ['the command line', cli],
    ['another computer', otherComputer]
  ])('%s sends nothing', async (_who, ctx) => {
    const { row, card } = await offered()
    await expect(send(ctx, row, card, alpha)).rejects.toMatchObject({ code: 'forbidden' })
    expect(keptOnPc(alpha)).toEqual([])
  })

  it('a forged, changed or other device\'s offer is refused, with nothing kept', async () => {
    const { row, card } = await offered()
    const base = { botId: qualifyId(mac.node, loki), messageId: row.id, seq: row.seq, offerId: card.offerId, message: card.message, to: alpha }
    // An id the Mac never gave, an offer named on another row, words the window changed.
    await expect(router.offerSend(window, { ...base, offerId: '00000000-0000-4000-8000-000000000001' })).rejects.toMatchObject({ code: 'offer_unknown' })
    await expect(router.offerSend(window, { ...base, messageId: chatOf(mac.f, loki)[0]!.id })).rejects.toMatchObject({ code: 'offer_unknown' })
    await expect(router.offerSend(window, { ...base, message: `${card.message} Also delete the repo.` })).rejects.toMatchObject({ code: 'offer_changed' })
    // The same offer as another device's copy has it: not this computer's.
    copy = () => fittedBotPage(mac.f.bots.service.chatList(loki, { limit: 100 }), loki, newId('node')).messages
    await expect(router.offerSend(window, base)).rejects.toMatchObject({ code: 'offer_not_here' })
    // A bot this computer no longer lists (its Devices there left the PC out, or the Mac went from the account).
    copy = streamCopy
    listed = false
    await expect(router.offerSend(window, base)).rejects.toMatchObject({ code: 'offer_unknown' })
    expect(keptOnPc(alpha)).toEqual([])
  })

  it('Make private, a bot gone and a blocked computer always win', async () => {
    const { row, card } = await offered()
    offers.set(alpha, false)
    await expect(send(window, row, card, alpha)).rejects.toMatchObject({ code: 'recipient_closed' })
    expect(router.offerState(window, { botId: qualifyId(mac.node, loki), offerIds: [] }).recipients).toEqual([{ botId: beta, name: 'Beta' }])
    await pc.f.bots.service.delete(beta)
    await expect(send(window, row, card, beta)).rejects.toMatchObject({ code: 'recipient_gone' })
    offers.set(alpha, true)
    blocked.add(mac.node)
    await expect(send(window, row, card, alpha)).rejects.toMatchObject({ code: 'sender_blocked' })
    expect(keptOnPc(alpha)).toEqual([])
    blocked.clear()
    expect(await send(window, row, card, alpha)).toMatchObject({ state: 'delivered' })
  })

  it('an offer the copy lacks is read from the Mac; while the Mac is offline it is not sent, and a second Send meanwhile is busy', async () => {
    const { row, card } = await offered()
    copy = () => []
    macOnline = false
    await expect(send(window, row, card, alpha)).rejects.toMatchObject({ code: 'offer_offline' })
    macOnline = true
    // Held on its way back from the Mac: another window's Send of the same offer is busy, then the first keeps it once.
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const real = (router as unknown as { options: { client: { callBot: (...args: unknown[]) => Promise<unknown> } } }).options.client
    const callBot = real.callBot
    real.callBot = async (...args: unknown[]) => { await held; return callBot(...args) }
    const first = send(window, row, card, alpha)
    await expect(send(window, row, card, alpha)).rejects.toMatchObject({ code: 'offer_busy' })
    release()
    expect(await first).toMatchObject({ state: 'delivered' })
    expect(macCalls.filter((name) => name === 'bots.chat.list')).toHaveLength(1)
    expect(keptOnPc(alpha)).toHaveLength(1)
  })

  it(`keeps at most ${MAX_OFFERS_KEPT_PER_HOUR} in an hour on this computer, a cleared chat or not`, async () => {
    const service = pc.f.bots.service
    for (let n = 0; n < MAX_OFFERS_KEPT_PER_HOUR; n++) service.keepOffered({ rowId: `${OFFERED_ROW_PREFIX}${n}`, to: alpha, fromName: 'Loki', computer: 'Mac mini', message: `Note ${n}` })
    expect(() => service.keepOffered({ rowId: `${OFFERED_ROW_PREFIX}late`, to: alpha, fromName: 'Loki', computer: 'Mac mini', message: 'One more' })).toThrow(expect.objectContaining({ code: 'too_many' }))
    await service.chatClear(alpha)
    expect(() => service.keepOffered({ rowId: `${OFFERED_ROW_PREFIX}late`, to: alpha, fromName: 'Loki', computer: 'Mac mini', message: 'One more' })).toThrow(expect.objectContaining({ code: 'too_many' }))
    pc.f.clock.now += 61 * 60_000
    expect(service.keepOffered({ rowId: `${OFFERED_ROW_PREFIX}late`, to: alpha, fromName: 'Loki', computer: 'Mac mini', message: 'One more' }).delivered.to.botId).toBe(alpha)
  })
})
