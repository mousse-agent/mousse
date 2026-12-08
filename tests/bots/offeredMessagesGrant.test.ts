/**
 * "Allow for this chat" (issue #2490 stage 2), on two real bot engines and `bots.db`s, one per computer: the Mac's real
 * gate (`remoteBotMethods`) and the PC's real router (`BotRouter`), which calls the Mac one way only. The PC's chat stream
 * of Loki is played by hand: its copy is the Mac's chat as the stream carries it to the PC, and what it brings in is
 * handed to the router as `RemoteBotChats` does (`observe`).
 *
 * Rows:
 * - a grant opens only from a person at a window showing that chat, for bots here that take offered messages, on a Mac
 *   that takes grants; another window sees it and does nothing else
 * - an offer to a granted bot, from a turn the granting window's message started, is kept here without a Send: once,
 *   inert, and the Mac hears it went; one to another bot waits for a Send
 * - another window's message, a forged token, a token of an ended grant, or an offer past its time: never sent on its own;
 *   expired ones are never sent by Send either, and the Mac hears so
 * - every end rule ends the grant, once, and the next message carries no token
 * - Make private and a block win while a Send waits on the Mac; a lost report is told again; the Mac takes reports from
 *   the device each offer was for alone; Make private of a Mac bot closes its offers there when the Mac takes the word
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { BotRouter, offeredRowId } from '../../src/mms/bridge/routed/BotRouter'
import type { HandlerContext } from '../../src/mms/protocol/handlers'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { fittedBotPage, remoteBotMethods, type RemoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import type { RemoteBotChatListener } from '../../src/mms/bridge/routed/RemoteBotChats'
import { translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import { BotOfferAccessStore } from '../../src/mms/bots/definitions/BotOfferAccessStore'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import type { BotChatMessage } from '../../src/shared/bots/personal/chat'
import { OFFERED_ROW_PREFIX, OFFER_ALLOWED_DROPPED_LINE, OFFER_TTL_MS, isRunToken, type BotChatGrantEnd, type BotOfferCard } from '../../src/shared/bots/personal/offers'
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
let q: string
let alpha: string
let beta: string
let offers: BotOfferAccessStore
let versions: Record<string, number>
let listed: boolean
let macOnline: boolean
let blocked: Set<string>
let router: BotRouter
/** The calls the PC sent the Mac, by name, and the params of each. */
const macCalls: Array<[string, Record<string, unknown>]> = []
/** Calls the Mac loses on the way back, by name, once each. */
const lose = new Set<string>()
/** The PC's side of Loki's chat stream: the listeners it holds, what hears what comes in, and the registry's changes. */
const streamListeners = new Set<RemoteBotChatListener>()
const observers = new Set<(node: NodeId, botId: string, messages: readonly RemoteBotMessage[]) => void>()
const changes = new Set<() => void>()
const closings = new Set<(id: string) => void>()

const ctx = (id: string, clientType = 'gui') => ({ connection: { clientType, id } }) as unknown as HandlerContext
const w1 = ctx('w1')
const w2 = ctx('w2')
const cli = ctx('c1', 'cli')

async function callMac(name: string, params: Record<string, unknown>): Promise<unknown> {
  macCalls.push([name, params])
  if (!macOnline) throw translateNetError(new NetError('peer_offline'), { node: mac.node, name: 'Mac mini' }, name) ?? new NetError('peer_offline')
  if (lose.delete(name)) throw new NetError('deadline_exceeded')
  return macHandles(pc.node, name, params)
}

/** The Mac's gate, as a call from `caller` reaches it. */
async function macHandles(caller: NodeId, name: string, params: Record<string, unknown>): Promise<unknown> {
  const context = { caller: { node: caller, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  const method = mac.methods.find((entry) => entry.method === name)
  if (!method) throw new NetError('forbidden')
  const valid = method.validate ? method.validate(params) : params
  method.authorize?.(valid, context)
  await method.authorizeNew?.(valid, context)
  return method.handle(valid, context)
}

/** Loki's chat as its stream carries it to the PC. */
const pcRows = (): BotChatMessage[] => fittedBotPage(mac.f.bots.service.chatList(loki, { limit: 100 }), loki, pc.node).messages as unknown as BotChatMessage[]
/** The PC's stream brings `rows` in, as `RemoteBotChats` hands them on. */
const streamBrings = (rows: readonly BotChatMessage[]) => {
  for (const observer of [...observers]) observer(mac.node, loki, rows as unknown as RemoteBotMessage[])
}
const offerOf = (row: { cards?: unknown[] }) => row.cards!.find((card) => (card as { type?: string }).type === 'offer') as BotOfferCard
const keptOnPc = (botId: string) => chatOf(pc.f, botId).filter((message) => message.id.startsWith(OFFERED_ROW_PREFIX))
/** The offer's card on the Mac, as the Mac keeps it. */
const onMac = (offerId: string) => offerOf(chatOf(mac.f, loki).find((row) => row.id === `bm_offer_${offerId}`)!)
const settled = async () => { for (let n = 0; n < 5; n++) await flush() }

beforeEach(async () => {
  versions = { 'bots.chat.send': 4, 'bots.devices.set': 2 }
  listed = true
  macOnline = true
  blocked = new Set()
  macCalls.length = 0
  lose.clear()
  streamListeners.clear()
  observers.clear()
  changes.clear()
  closings.clear()
  mac = { node: newId('node') as NodeId } as Computer
  mac.f = botFixture({ deviceLimit: () => 'accept_edits', deviceName: (node) => (node === pc?.node ? 'ANIMATRIX' : undefined) })
  mac.methods = remoteBotMethods({ bots: () => mac.f.bots.service, deviceLimit: () => 'accept_edits', reach: { level: () => 'use', canReach: () => true } })
  pc = { node: newId('node') as NodeId } as Computer
  offers = new BotOfferAccessStore(join(mac.f.base, 'pc-bots'))
  pc.f = botFixture({ offerAccess: offers })
  await mac.f.bots.reconcileOnStartup()
  await pc.f.bots.reconcileOnStartup()
  loki = (await createBot(mac.f, { name: 'Loki', description: 'Watch the Mac builds.', reply: 'Hello.' })).botId
  q = qualifyId(mac.node, loki)
  alpha = (await createBot(pc.f, { name: 'Alpha', description: 'Keep track of bugs.', reply: 'Hello.' })).botId
  beta = (await createBot(pc.f, { name: 'Beta', description: 'Plan the week.', reply: 'Hello.' })).botId
  router = new BotRouter({
    client: { callBot: (_node: NodeId, method: string, params: Record<string, unknown>) => callMac(method, params), botVersions: async () => versions } as never,
    registry: {
      row: (node: NodeId, botId: string) => (listed && node === mac.node && botId === loki ? { name: 'Loki', node, botId } : undefined),
      rows: () => [],
      onChange: (listener: () => void) => { changes.add(listener); return () => changes.delete(listener) },
      chats: {
        open: async (_node: NodeId, _botId: string, listener: RemoteBotChatListener = {}) => {
          streamListeners.add(listener)
          return { close: () => streamListeners.delete(listener) }
        },
        messages: () => pcRows(),
        observe: (listener: (node: NodeId, botId: string, messages: readonly RemoteBotMessage[]) => void) => { observers.add(listener); return () => observers.delete(listener) }
      }
    } as never,
    localBots: () => pc.f.bots.service,
    online: () => macOnline,
    name: () => 'Mac mini',
    self: () => pc.node,
    enabled: () => true,
    emit: () => undefined,
    blocked: (node) => blocked.has(node),
    offersClosed: (listener) => offers.onClosed(listener),
    onConnectionClosed: (listener) => { closings.add(listener); return () => closings.delete(listener) },
    now: () => mac.f.clock.now
  })
})
afterEach(() => {
  router.close()
  mac.f.close()
  pc.f.close()
})

async function tool(prepared: Awaited<ReturnType<typeof start>>['prepared'], threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const tools = new Map(botTools(() => ({ host: mac.f.bots.tools })).map((entry) => [entry.name, entry]))
  const call = { caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' }, turn: { threadId, bot: prepared.authority }, toolCallId: `call-${Math.random()}`, signal: new AbortController().signal, transport: 'mcp' } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, call)
}

/** The owner writes to Loki from window `from`; Loki's chat turn that message started, running. */
async function ownerFrom(from: HandlerContext, text: string) {
  await router.dispatch(from, 'bots.chat.send', { botId: q, text, clientRequestId: `m-${Math.random()}` })
  await flush()
  const activation = mac.f.store.laneActivations(loki, 'chat', ['running'])[0]!
  return { activation, ...(await start(mac.f, activation.id)) }
}

/** Loki offers `message` (for `to`) in `turn`; the row as the PC's stream carries it. */
async function offers_(turn: Awaited<ReturnType<typeof ownerFrom>>, message: string, to?: string) {
  const answer = await tool(turn.prepared, turn.payload.threadId, 'bot_offer', { message, ...(to ? { to } : {}) })
  expect(answer.isError, answer.text).toBeFalsy()
  const row = pcRows().filter((entry) => entry.id.startsWith('bm_offer_')).at(-1)!
  return { row, card: offerOf(row) }
}

const send = (from: HandlerContext, row: BotChatMessage, card: BotOfferCard, to: string) =>
  router.offerSend(from, { botId: q, messageId: row.id, seq: row.seq, offerId: card.offerId, message: card.message, to })

/** The window shows Loki's chat, and allows it for `recipients`. */
async function allow(from: HandlerContext, recipients: string[]) {
  await router.focus(from, q, true)
  return router.grantOpen(from, { botId: q, recipients })
}

describe('Allow for this chat', () => {
  it('opens only from a person at a window showing the chat, for bots here that take offered messages, on a Mac that takes grants', async () => {
    await expect(router.grantOpen(cli, { botId: q, recipients: [alpha] })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(router.grantOpen(w1, { botId: q, recipients: [alpha] })).rejects.toMatchObject({ code: 'grant_not_shown' })
    await router.focus(w1, q, true)
    await expect(router.grantOpen(w1, { botId: q, recipients: [] })).rejects.toMatchObject({ code: 'grant_recipients' })
    await expect(router.grantOpen(w1, { botId: q, recipients: ['bot-000000000000'] })).rejects.toMatchObject({ code: 'recipient_gone' })
    offers.set(beta, false)
    await expect(router.grantOpen(w1, { botId: q, recipients: [alpha, beta] })).rejects.toMatchObject({ code: 'recipient_closed' })
    blocked.add(mac.node)
    await expect(router.grantOpen(w1, { botId: q, recipients: [alpha] })).rejects.toMatchObject({ code: 'sender_blocked' })
    blocked.clear()
    macOnline = false
    await expect(router.grantOpen(w1, { botId: q, recipients: [alpha] })).rejects.toMatchObject({ code: 'grant_offline' })
    macOnline = true
    // A Mac from before grants: refused, and every window says so. No wider way.
    versions = { 'bots.chat.send': 3 }
    await expect(router.grantOpen(w1, { botId: q, recipients: [alpha] })).rejects.toMatchObject({ code: 'grant_unsupported' })
    expect((await router.grantState(w2, { botId: q })).grant).toMatchObject({ active: false, unsupported: true })
    versions = { 'bots.chat.send': 4 }

    expect((await router.grantOpen(w1, { botId: q, recipients: [alpha] })).grant).toMatchObject({ active: true, mine: true, recipients: [{ botId: alpha, name: 'Alpha' }] })
    // Another window sees it, and does nothing else.
    expect((await router.grantState(w2, { botId: q })).grant).toMatchObject({ active: true, recipients: [{ botId: alpha, name: 'Alpha' }] })
    expect((await router.grantState(w2, { botId: q })).grant).not.toHaveProperty('mine')
    await router.focus(w2, q, true)
    await expect(router.grantOpen(w2, { botId: q, recipients: [alpha] })).rejects.toMatchObject({ code: 'grant_elsewhere' })
    expect(() => router.grantEnd(w2, { botId: q })).toThrow(expect.objectContaining({ code: 'grant_elsewhere' }))
    expect((await router.grantState(w1, { botId: q })).grant).toMatchObject({ active: true, mine: true })
  })

  it('an offer to a granted bot, in a turn the window\'s message started, is kept there once with no Send, starts nothing, and the Mac hears it went', async () => {
    await allow(w1, [alpha])
    const turn = await ownerFrom(w1, 'If the build breaks, tell Alpha.')
    const owner = (turn.activation.trigger as { owner?: { offers?: number; run?: string } }).owner
    expect(owner).toMatchObject({ node: pc.node, offers: 2 })
    expect(isRunToken(owner?.run)).toBe(true)
    const turnsBefore = pc.f.store.listActivations(alpha).length
    const { row, card } = await offers_(turn, 'Build 412 fails on the login page.', 'alpha')
    expect(card).toMatchObject({ forYou: true, run: owner!.run, state: 'queued' })

    streamBrings([row])
    await settled()
    expect(keptOnPc(alpha)).toHaveLength(1)
    expect(pc.f.store.listActivations(alpha)).toHaveLength(turnsBefore)
    expect(onMac(card.offerId)).toMatchObject({ state: 'delivered', sentTo: 'Alpha' })
    // The stream brings it again (its outcome, a snapshot): still once, and told once.
    streamBrings(pcRows())
    await settled()
    expect(keptOnPc(alpha)).toHaveLength(1)
    expect(macCalls.filter(([name]) => name === 'bots.offers.outcome')).toHaveLength(1)

    // One for a bot the grant does not name, or naming none, waits for a Send; Send then keeps it.
    const other = await offers_(turn, 'Plan a fix for Friday.', 'Beta')
    const unnamed = await offers_(turn, 'Ping someone.')
    streamBrings([other.row, unnamed.row])
    await settled()
    expect(keptOnPc(beta)).toEqual([])
    expect(onMac(other.card.offerId).state).toBe('queued')
    expect(await send(w1, other.row, other.card, beta)).toMatchObject({ state: 'delivered' })
    await settled()
    expect(onMac(other.card.offerId)).toMatchObject({ state: 'delivered', sentTo: 'Beta' })
  })

  it('another window\'s message carries no token, and a forged token is never one of the grant\'s: neither offer is sent on its own', async () => {
    await allow(w1, [alpha])
    await router.focus(w2, q, true)
    const fromW2 = await ownerFrom(w2, 'Tell Alpha.')
    expect((fromW2.activation.trigger as { owner?: { run?: string } }).owner?.run).toBeUndefined()
    const plain = await offers_(fromW2, 'From the second window.', 'Alpha')
    streamBrings([plain.row])
    await settled()
    expect(keptOnPc(alpha)).toEqual([])
    await finish(mac.f, fromW2.payload, 'completed', { text: 'ok' })

    // A turn whose token the PC never issued (written on the Mac's turn by hand): expired, by grant and by Send.
    const turn = await ownerFrom(w1, 'Tell Alpha.')
    const forged = '6f1d2a8e-4b0c-4c3e-9a1b-7d2e5f3a9c11'
    const trigger = { ...turn.activation.trigger, owner: { ...(turn.activation.trigger as { owner: object }).owner, run: forged } }
    mac.f.store.run('UPDATE bot_activations SET trigger_json = ? WHERE id = ?', JSON.stringify(trigger), turn.activation.id)
    const { row, card } = await offers_(turn, 'Forged.', 'Alpha')
    expect(card.run).toBe(forged)
    streamBrings([row])
    await settled()
    expect(keptOnPc(alpha)).toEqual([])
    expect(onMac(card.offerId).state).toBe('expired')
    await expect(send(w1, row, card, alpha)).rejects.toMatchObject({ code: 'offer_expired' })
  })

  it('another window\'s message that joins a granted turn takes its token off; a resend carries the token it was first sent with', async () => {
    const runOf = (trigger: unknown) => (trigger as { owner?: { run?: string } }).owner?.run
    await allow(w1, [alpha])
    await router.focus(w2, q, true)
    const granted = await ownerFrom(w1, 'Tell Alpha when it builds.')
    expect(isRunToken(runOf(granted.activation.trigger))).toBe(true)
    await router.dispatch(w2, 'bots.chat.send', { botId: q, text: 'And add this.', clientRequestId: 'join-w2' })
    await flush()
    expect(runOf(mac.f.store.activation(granted.activation.id)!.trigger)).toBeUndefined()
    // The turn was told its first message came with the chat allowed: the message that takes it off says so.
    expect(mac.f.store.pendingWorkNotes(granted.activation.id).at(-1)!.text).toContain(OFFER_ALLOWED_DROPPED_LINE)
    expect(mac.f.bots.offerSituation(loki, granted.activation.id).allowed).toBeUndefined()
    const after = await offers_(granted, 'After the join.', 'Alpha')
    expect(after.card).not.toHaveProperty('run')
    streamBrings([after.row])
    await settled()
    expect(keptOnPc(alpha)).toEqual([])
    await finish(mac.f, granted.payload, 'completed', { text: 'ok' })

    // The same message sent again (its answer lost): the token it first went with, the grant ended or not.
    const sentRun = () => (macCalls.filter(([name]) => name === 'bots.chat.send').at(-1)![1] as { run?: string }).run
    await router.dispatch(w1, 'bots.chat.send', { botId: q, text: 'Once.', clientRequestId: 'resend-1' })
    const first = sentRun()
    expect(isRunToken(first)).toBe(true)
    router.grantEnd(w1, { botId: q })
    await router.dispatch(w1, 'bots.chat.send', { botId: q, text: 'Once.', clientRequestId: 'resend-1' }).catch(() => undefined)
    expect(sentRun()).toBe(first)
  })

  it.each<[BotChatGrantEnd, string, () => void | Promise<void>]>([
    ['ended', 'End access', () => { router.grantEnd(w1, { botId: q }) }],
    ['left', 'leaving the chat', async () => { await router.focus(w1, q, false) }],
    ['closed', 'closing the window', () => { for (const close of [...closings]) close('w1') }],
    ['private', 'Make private of a granted bot', () => { offers.set(alpha, false) }],
    ['blocked', 'blocking the Mac', () => { blocked.add(mac.node); for (const change of [...changes]) change() }],
    ['removed', 'the Mac no longer listing Loki here', () => { listed = false; for (const change of [...changes]) change() }],
    ['offline', 'losing the Mac', () => { macOnline = false; for (const change of [...changes]) change() }],
    ['offline', 'the stream coming back anew (a restart)', () => { for (const listener of [...streamListeners]) listener.snapshot?.() }],
    ['offline', 'the stream replaying from its copy (a dropped connection came back)', () => { for (const listener of [...streamListeners]) listener.restarted?.() }],
    ['offline', 'the stream ending', () => { for (const listener of [...streamListeners]) listener.ended?.('peer_offline') }],
    ['removed', 'the Mac no longer offering Loki here (its stream ends so)', () => { for (const listener of [...streamListeners]) listener.ended?.('stream_unknown') }]
  ])('ends on %s (%s), once; what it left unsent is expired and the Mac hears so; nothing reopens it', async (reason, _what, endIt) => {
    await allow(w1, [alpha])
    const turn = await ownerFrom(w1, 'Tell Beta.')
    // An offer under it that waits for a Send (not a granted bot).
    const waiting = await offers_(turn, 'For Beta.', 'Beta')
    await endIt()
    await settled()
    expect((await router.grantState(w1, { botId: q })).grant).toMatchObject({ active: false, ended: reason })
    expect(router.grants.all()).toEqual([])
    if (reason !== 'offline' && reason !== 'blocked' && reason !== 'removed') expect(onMac(waiting.card.offerId).state).toBe('expired')
    // Another offer of that same turn: expired, never sent; Send too.
    macOnline = true
    listed = true
    blocked.clear()
    offers.set(alpha, true)
    const late = await offers_(turn, 'After the end.', 'Alpha')
    streamBrings([late.row])
    await settled()
    expect(keptOnPc(alpha)).toEqual([])
    await expect(send(w1, late.row, late.card, alpha)).rejects.toMatchObject({ code: 'offer_expired' })
    await finish(mac.f, turn.payload, 'completed', { text: 'ok' })
    // The window's next message carries no token.
    await router.focus(w1, q, true)
    const next = await ownerFrom(w1, 'Again.')
    expect((next.activation.trigger as { owner?: { run?: string } }).owner?.run).toBeUndefined()
  })

  it('Make private and a block win even while a Send waits on the Mac', async () => {
    const turn = await ownerFrom(w1, 'Tell Alpha.')
    const { row, card } = await offers_(turn, 'Waits on the Mac.', 'Alpha')
    // The copy lacks it, so Send reads it from the Mac; meanwhile Alpha is made private.
    const chats = (router as unknown as { options: { registry: { chats: { messages: () => unknown[] } } } }).options.registry.chats
    const copyless = vi.spyOn(chats, 'messages').mockReturnValue([])
    const real = (router as unknown as { options: { client: { callBot: (...args: unknown[]) => Promise<unknown> } } }).options.client
    const callBot = real.callBot
    real.callBot = async (...args: unknown[]) => {
      const answer = await callBot(...args)
      if (args[1] === 'bots.chat.list') offers.set(alpha, false)
      return answer
    }
    await expect(send(w1, row, card, alpha)).rejects.toMatchObject({ code: 'recipient_closed' })
    offers.set(alpha, true)
    real.callBot = async (...args: unknown[]) => {
      const answer = await callBot(...args)
      if (args[1] === 'bots.chat.list') blocked.add(mac.node)
      return answer
    }
    await expect(send(w1, row, card, alpha)).rejects.toMatchObject({ code: 'sender_blocked' })
    copyless.mockRestore()
    expect(keptOnPc(alpha)).toEqual([])
  })

  it('an offer past its time is expired, by Send and by grant, and the Mac hears so; one with no word from the PC shows unknown there', async () => {
    await allow(w1, [alpha])
    const turn = await ownerFrom(w1, 'Tell Alpha later.')
    const { row, card } = await offers_(turn, 'Old news.', 'Beta')
    mac.f.clock.now += OFFER_TTL_MS + 60_000
    await expect(send(w1, row, card, beta)).rejects.toMatchObject({ code: 'offer_expired' })
    // Send found it expired: the Mac hears so then, not only when the offer next comes in.
    await settled()
    expect(onMac(card.offerId).state).toBe('expired')
    // Expired is final there: a late report of another state changes nothing.
    await macHandles(pc.node, 'bots.offers.outcome', { botId: loki, offerId: card.offerId, state: 'busy' })
    expect(onMac(card.offerId).state).toBe('expired')
  })

  it('a grant opened later never takes over a turn an ended one started; End access wins over an Allow still on its way', async () => {
    const runOf = (trigger: unknown) => (trigger as { owner?: { run?: string } }).owner?.run
    await allow(w1, [alpha])
    const turn = await ownerFrom(w1, 'Tell Alpha when it builds.')
    const first = runOf(turn.activation.trigger)
    router.grantEnd(w1, { botId: q })
    await allow(w2, [alpha])
    // The second window's message, with its own grant's token, joins the turn: the turn keeps its own, now dead.
    await router.dispatch(w2, 'bots.chat.send', { botId: q, text: 'And this.', clientRequestId: 'join-new-grant' })
    await flush()
    expect(runOf(mac.f.store.activation(turn.activation.id)!.trigger)).toBe(first)
    const { row, card } = await offers_(turn, 'After the takeover try.', 'Alpha')
    streamBrings([row])
    await settled()
    expect(keptOnPc(alpha)).toEqual([])
    expect(onMac(card.offerId).state).toBe('expired')
    router.grantEnd(w2, { botId: q })

    // Allow, then End access while Allow still waits on the Mac's versions: nothing opens after the end.
    await allow(w1, [alpha])
    const client = (router as unknown as { options: { client: { botVersions: () => Promise<Record<string, number>> } } }).options.client
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    const versionsNow = vi.spyOn(client, 'botVersions').mockImplementationOnce(async () => { await held; return versions })
    const pending = router.grantOpen(w1, { botId: q, recipients: [alpha, beta] })
    await flush()
    expect(router.grantEnd(w1, { botId: q }).grant).toMatchObject({ active: false, ended: 'ended' })
    release()
    expect((await pending).grant).toMatchObject({ active: false })
    expect(router.grants.all()).toEqual([])
    versionsNow.mockRestore()
  })

  it('a report that was lost is told again the next time the offer comes in, or on its own a while later; the Mac takes reports from the device it was for alone', async () => {
    const turn = await ownerFrom(w1, 'Tell Alpha.')
    const { row, card } = await offers_(turn, 'Lost on the way back.', 'Alpha')
    lose.add('bots.offers.outcome')
    expect(await send(w1, row, card, alpha)).toMatchObject({ state: 'delivered' })
    await settled()
    expect(onMac(card.offerId).state).toBe('queued')
    streamBrings([row])
    await settled()
    expect(onMac(card.offerId)).toMatchObject({ state: 'delivered', sentTo: 'Alpha' })

    // One that never comes in again (a busy chat pushed it out of the next snapshot): told on its own.
    const quiet = await offers_(turn, 'Pushed out of the snapshot.', 'Alpha')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      lose.add('bots.offers.outcome')
      expect(await send(w1, quiet.row, quiet.card, alpha)).toMatchObject({ state: 'delivered' })
      await settled()
      expect(onMac(quiet.card.offerId).state).toBe('queued')
      await vi.advanceTimersByTimeAsync(30_000)
    } finally {
      vi.useRealTimers()
    }
    await settled()
    expect(onMac(quiet.card.offerId)).toMatchObject({ state: 'delivered', sentTo: 'Alpha' })

    // Another device says it was sent, or expired: there is no such offer for it.
    const other = await offers_(turn, 'Only for the PC.', 'Alpha')
    await expect(macHandles(newId('node') as NodeId, 'bots.offers.outcome', { botId: loki, offerId: other.card.offerId, state: 'delivered', to: 'Alpha' })).rejects.toMatchObject({ code: 'stream_unknown' })
    expect(onMac(other.card.offerId).state).toBe('queued')
    // Sent is final.
    await macHandles(pc.node, 'bots.offers.outcome', { botId: loki, offerId: card.offerId, state: 'expired' })
    expect(onMac(card.offerId).state).toBe('delivered')
  })

  it('Make private of a Mac bot ends its chat\'s grant here and asks the Mac to close its offered messages too, when the Mac takes the word', async () => {
    const devicesSet = () => macCalls.filter(([name]) => name === 'bots.devices.set').at(-1)![1]
    await allow(w1, [alpha])
    await router.dispatch(w1, 'bots.devices.set', { botId: q, access: { mode: 'this_computer' }, offers: false }).catch(() => undefined)
    expect((await router.grantState(w1, { botId: q })).grant).toMatchObject({ active: false, ended: 'private' })
    expect(devicesSet()).toMatchObject({ offers: false })
    versions = { 'bots.chat.send': 4, 'bots.devices.set': 1 }
    await router.dispatch(w1, 'bots.devices.set', { botId: q, access: { mode: 'this_computer' }, offers: false }).catch(() => undefined)
    expect(devicesSet()).not.toHaveProperty('offers')
    // A window never opens them there.
    await expect(router.dispatch(w1, 'bots.devices.set', { botId: q, access: { mode: 'this_computer' }, offers: true })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('a turn from the PC is told whether its message came with the chat allowed, and what became of its offers there', async () => {
    await allow(w1, [alpha])
    const turn = await ownerFrom(w1, 'Tell Alpha.')
    expect(mac.f.bots.offerSituation(loki, turn.activation.id)).toEqual({ allowed: true, offers: [] })
    const { row, card } = await offers_(turn, 'Build 413 fails.', 'Alpha')
    expect(mac.f.bots.offerSituation(loki, turn.activation.id).offers).toEqual([{ offerId: card.offerId, message: 'Build 413 fails.', computer: 'ANIMATRIX', state: 'queued' }])
    streamBrings([row])
    await settled()
    await finish(mac.f, turn.payload, 'completed', { text: 'ok' })
    // The next message, from another window: no word of the chat being allowed, and the offer as the PC said.
    await router.focus(w2, q, true)
    const next = await ownerFrom(w2, 'Did Alpha get it?')
    const delivered = { offers: [{ offerId: card.offerId, message: 'Build 413 fails.', computer: 'ANIMATRIX', state: 'delivered', sentTo: 'Alpha' }] }
    expect(mac.f.bots.offerSituation(loki, next.activation.id)).toEqual(delivered)
    // Any other chat turn (written on this computer, a wake) is told what became of them too, never that it was allowed:
    // the list goes only when the offers are old.
    expect(mac.f.bots.offerSituation(loki, 'act_00000000-0000-0000-0000-000000000000')).toEqual(delivered)
    expect(mac.f.bots.offerSituation(loki)).toEqual(delivered)
  })

  it('a PC that does not report (stage 1) has its offers marked unsupported on the Mac, and reads them in the shape it knows', async () => {
    versions = { 'bots.chat.send': 3 }
    const turn = await ownerFrom(w1, 'Tell Alpha.')
    expect((turn.activation.trigger as { owner?: { offers?: number } }).owner?.offers).toBe(1)
    const { card } = await offers_(turn, 'Older PC.', 'Alpha')
    expect(onMac(card.offerId).state).toBe('unsupported')
    // As the PC reads it: stage 1's card fields alone (its parser refuses any other), so its Send still works.
    expect(Object.keys(card).sort()).toEqual(['computer', 'forYou', 'message', 'offerId', 'to', 'type'])
    expect(offeredRowId(mac.node, loki, card.offerId)).toMatch(/^bm_offered_/)
  })
})
