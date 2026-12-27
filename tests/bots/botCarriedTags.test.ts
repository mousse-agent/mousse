/**
 * A tag the owner writes in one bot's chat from a device that reaches two bots whose computers do not reach each other
 * (`BotCarrier`, docs/bots.md "Carried by a device that reaches both"), over three real bot engines and `bots.db`s joined
 * through each computer's real gate (`remoteBotMethods`), as `botReplyChannel.test.ts` joins two. The case it was built
 * for: a laptop with no bots of its own lists Alpha (on the desk computer) and Beta (on the Mac mini); neither of those
 * computers shares its bot with the other. Every call goes from the laptop, except where a row pairs two others on
 * purpose (one-way sharing).
 *
 * Rows:
 * - no messages before: the owner's @Beta in Alpha's chat reaches Beta through the laptop, by chip or typed, and Beta's
 *   answer reaches Alpha the same way; a reply can't be answered, so two bots never loop
 * - before the fix the laptop answered `not_here` and the tag ended there
 * - both bots on one computer: the tag stays on that computer, nothing is carried
 * - one-way sharing: the Mac mini also reaches Alpha and pulls it itself; Beta gets it once
 * - duplicate names, the receiving computer away or too old, the switches, Devices: each said, nothing twice
 * - privacy: what each computer learns is a name and a random route; a reply the laptop never carried goes nowhere
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { RemoteBotOutbox } from '../../src/mms/bridge/routed/RemoteBotOutbox'
import { BotCarrier, CarryLater } from '../../src/mms/bridge/routed/BotCarrier'
import type { RemoteBotRow } from '../../src/mms/bridge/routed/RemoteBotRegistry'
import { translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { botMessageFrom } from '../../src/shared/bots/personal/botMessages'
import { BOT_CARRY_METHOD, BOT_OUTBOX_OUTCOME_METHOD } from '../../src/shared/bots/personal/botOutbox'
import { botTag } from '../../src/shared/botLink'
import { qualifyId } from '../../src/shared/threadRef'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { systemClock } from '../../src/mms/net/clock'
import type { IdentityService } from '../../src/mms/net/contracts'
import { NetDatabase } from '../../src/mms/net/store/database'
import { SqliteExecutionLedger } from '../../src/mms/net/store/executions'
import { DurableRpcDispatcher } from '../../src/mms/net/sync/rpcDispatcher'
import type { NodeDelegation, Roster } from '../../src/shared/net'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

interface Computer {
  node: NodeId
  name: string
  f: BotFixture
  /** Its bots whose Devices leave out a computer, by bot id: the computers left out. */
  hidden: Map<string, Set<string>>
  /** Its bots whose "Messages from other computers' bots" switch is off. */
  closed: Set<string>
  methods: RpcMethod[]
  /** Away: every call to it fails as a computer offline does, and its rows show offline. */
  away?: boolean
  /** An older Mousse: it does not take carried messages. */
  old?: boolean
}

const names = new Map<string, string>()
const closers: Array<() => void> = []
let laptop: Computer
let desk: Computer
let mac: Computer
let alpha: string
let beta: string
/** Every call made, from which computer to which. */
let calls: Array<{ from: string; to: string; method: string; params: Record<string, unknown> }>
let carrier: BotCarrier
let outbox: RemoteBotOutbox
/** What the laptop lists, from which computers. */
let listed: Computer[]

function computer(name: string): Computer {
  const c = { node: newId('node') as NodeId, name, hidden: new Map(), closed: new Set<string>() } as Computer
  names.set(c.node, name)
  c.f = botFixture({
    deviceName: (node) => names.get(node),
    offerAccess: { open: (botId) => !c.closed.has(botId) }
  })
  let caller = ''
  c.methods = remoteBotMethods({
    bots: () => c.f.bots.service,
    reach: { canReach: (botId: string) => !c.hidden.get(botId)?.has(caller) }
  }).map((method) => ({ ...method, handle: (value: unknown, context: RpcContext) => { caller = context.caller.node; return method.handle(value, context) }, authorize: (value: unknown, context: RpcContext) => { caller = context.caller.node; return method.authorize?.(value, context) } }) as RpcMethod)
  return c
}

/** A bot call from `from` to `to`, as the gate there runs it. */
async function callBot(from: Computer, to: Computer, name: string, params: Record<string, unknown>): Promise<unknown> {
  calls.push({ from: from.name, to: to.name, method: name, params })
  if (to.away) throw Object.assign(new Error(`${to.name} is offline`), { code: 'computer_offline' })
  const context = { caller: { node: from.node, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  try {
    const method = to.methods.find((entry) => entry.method === name)
    if (!method) throw new NetError('forbidden')
    const valid = method.validate ? method.validate(params) : params
    method.authorize?.(valid, context)
    await method.authorizeNew?.(valid, context)
    return await method.handle(valid, context)
  } catch (error) {
    throw translateNetError(error, { node: to.node, name: to.name }, name, { reasons: true }) ?? error
  }
}

/** `from`'s copy of `to`'s bots feed: the bots `to` lets it reach, with what waits for it. */
function rowsOf(from: Computer, to: Computer): RemoteBotRow[] {
  return to.f.bots.service.list().bots.filter((bot) => !to.hidden.get(bot.id)?.has(from.node)).map((bot) => {
    const waiting = to.f.bots.outboxWaiting(bot.id, from.node)
    return {
      ...bot, id: qualifyId(to.node, bot.id), botId: bot.id, node: to.node, computerName: to.name, readSeq: 0, telling: { attention: [] },
      ...(waiting ? { outbox: waiting } : {}),
      ...(to.away ? { offline: true as const } : {})
    } as unknown as RemoteBotRow
  })
}

/**
 * A change sent with a key goes through the receiving computer's real request ledger (`DurableRpcDispatcher` over its
 * own net database): the first call runs, and a call again with the same key from the same computer gets what the first
 * one gave. One dispatcher per receiving computer, with its remote bot methods.
 */
const dispatchers = new Map<string, DurableRpcDispatcher>()
const delegationOf = (node: string) => ({ subject: node, keyEpoch: 1, issuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, caps: ['read', 'chat', 'write'] }) as unknown as NodeDelegation
function dispatcherOf(to: Computer): DurableRpcDispatcher {
  const held = dispatchers.get(to.node)
  if (held) return held
  const directory = mkdtempSync(join(tmpdir(), 'mousse-carry-ledger-'))
  const db = new NetDatabase({ profileDir: directory })
  closers.push(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  const identity = {
    self: () => ({ user: 'usr_owner', node: to.node }),
    pinnedRootKey: () => 'root',
    // Every computer of the test is on the owner's roster.
    roster: () => ({ nodes: [...names.keys()].map(delegationOf), revoked: [] }) as unknown as Roster,
    rosterState: () => 'ok',
    verifySigned: (signed: unknown) => signed
  } as unknown as IdentityService
  const rpc = new DurableRpcDispatcher({ db, executions: new SqliteExecutionLedger(db), identity, clock: systemClock })
  for (const method of to.methods) rpc.register(method)
  dispatchers.set(to.node, rpc)
  return rpc
}
async function ledgered(from: Computer, to: Computer, method: string, params: Record<string, unknown>, idem?: string): Promise<unknown> {
  if (!idem) return callBot(from, to, method, params)
  calls.push({ from: from.name, to: to.name, method, params })
  if (to.away) throw Object.assign(new Error(`${to.name} is offline`), { code: 'computer_offline' })
  try {
    return await dispatcherOf(to).dispatch(method, params, idem, { id: newId('rpc'), caller: { node: from.node, user: 'usr_owner', delegation: delegationOf(from.node) }, signal: new AbortController().signal, deadlineAt: Date.now() + 60_000, progress() {} } as never)
  } catch (error) {
    throw translateNetError(error, { node: to.node, name: to.name }, method, { reasons: true }) ?? error
  }
}

const byNode = (node: string): Computer => [laptop, desk, mac, ...listed].find((c) => c.node === node)!

/** The laptop's pull of what waits for it, with the carrier, as `BridgeProfileService` builds them. */
function laptopOutbox(withCarrier = true): RemoteBotOutbox {
  return new RemoteBotOutbox({
    registry: { rows: () => listed.flatMap((c) => rowsOf(laptop, c)), onChange: () => () => undefined },
    callBot: (node, method, params) => callBot(laptop, byNode(node), method, params),
    starterOf: (node) => node,
    receive: (input) => laptop.f.bots.receiveOutboxItem(input),
    ...(withCarrier ? { carrier } : {}),
    enabled: () => true
  })
}

beforeEach(async () => {
  calls = []
  dispatchers.clear()
  laptop = computer('Laptop')
  desk = computer('Desk')
  mac = computer('Mac mini')
  for (const c of [laptop, desk, mac]) await c.f.bots.reconcileOnStartup()
  alpha = (await createBot(desk.f, { name: 'Alpha', description: 'Watch the builds.', reply: 'Hello.' })).botId
  beta = (await createBot(mac.f, { name: 'Beta', description: 'Run the Mac.', reply: 'Hello.' })).botId
  // Each is shared with the laptop alone: the desk and the Mac mini do not reach each other's bot.
  desk.hidden.set(alpha, new Set([mac.node]))
  mac.hidden.set(beta, new Set([desk.node]))
  listed = [desk, mac]
  let n = 0
  carrier = new BotCarrier({
    registry: { rows: () => listed.flatMap((c) => rowsOf(laptop, c)) },
    callBot: (node, method, params, options) => ledgered(laptop, byNode(node), method, params, options.idem),
    offers: async (node) => !byNode(node).old,
    memory: () => laptop.f.bots.carrierMemory(),
    now: () => laptop.f.clock.now,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
  })
  outbox = laptopOutbox()
})
afterEach(() => {
  for (const close of closers.splice(0).reverse()) close()
  outbox.close()
  for (const c of [laptop, desk, mac]) c.f.close()
})

async function tool(c: Computer, name: string, prepared: PreparedBotTurn, threadId: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
  const tools = new Map(botTools(() => ({ host: c.f.bots.tools })).map((entry) => [entry.name, entry]))
  const ctx = {
    caller: { threadId, runId: 'r', provider: 'pi', accessLevel: 'lineage' },
    turn: { threadId, bot: prepared.authority },
    toolCallId: `call-${Math.random()}`,
    signal: new AbortController().signal,
    transport: 'mcp'
  } as unknown as ToolCallContext
  return (tools.get(name) as MousseTool).handler(args, ctx)
}

/** The owner's message in bot `botId`'s chat on `c`, as the laptop's window sends it there (`bots.chat.send`). */
async function ownerWrites(c: Computer, botId: string, text: string, id = `m-${Math.random()}`) {
  const { message } = await c.f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = c.f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { messageId: message.id, activation, ...(await start(c.f, activation.id)) }
}

async function messageTurn(c: Computer, botId: string) {
  await flush()
  const activation = c.f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('botmsg:'))
  if (!activation) return undefined
  return { activation, ...(await start(c.f, activation.id)) }
}

const outboxStates = (c: Computer, botId: string) => (c.f.store.all("SELECT value FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'bot-outbox:*'", botId) as Array<{ value: string }>)
  .map((row) => JSON.parse(row.value) as { kind: string; state: string; toName: string; seq: number; takenBy?: string; declined: string[] }).sort((a, b) => a.seq - b.seq)
const botRows = (c: Computer, botId: string) => chatOf(c.f, botId).filter((message) => message.id.startsWith('bm_botmsg_')).map((row) => botMessageFrom(row))
const chip = (c: Computer, botId: string, name: string) => botTag(qualifyId(c.node, botId), name)
const turnsOf = (c: Computer, botId: string) => c.f.store.all("SELECT id FROM bot_activations WHERE bot_id = ? AND idempotency_key GLOB 'botmsg:*'", botId).length

describe('one-way sharing', () => {
  it('the Mac mini also reaches Alpha and pulls the tag itself: Beta gets it once', async () => {
    desk.hidden.delete(alpha)
    const macOutbox = new RemoteBotOutbox({
      registry: { rows: () => rowsOf(mac, desk), onChange: () => () => undefined },
      callBot: (node, method, params) => callBot(mac, byNode(node), method, params),
      starterOf: (node) => node,
      receive: (input) => mac.f.bots.receiveOutboxItem(input),
      enabled: () => true
    })
    await ownerWrites(desk, alpha, '@Beta hi')
    await Promise.all([macOutbox.pass(), outbox.pass()])
    await macOutbox.pass()
    await outbox.pass()
    macOutbox.close()
    expect(turnsOf(mac, beta)).toBe(1)
    expect(outboxStates(desk, alpha)).toMatchObject([{ state: 'delivered' }])
  })
})

describe('where the work of a carry came from', () => {
  it("this computer for what was sent from here, what the bot writes in that turn to the bot the tag went to, and the answers; else the computer it was pulled from", async () => {
    const [text, id] = ['@Beta hi', 'm-from-here']
    let answer!: (value: unknown) => void
    carrier.sending(desk.node, alpha, text, 'local', new Promise((resolve) => { answer = resolve }))
    const { message } = await desk.f.bots.service.chatSend({ botId: alpha, text, clientRequestId: id })
    const tag = desk.f.bots.outboxFor(alpha, laptop.node, true).items[0]!
    const item = { node: desk.node, from: tag.from, item: tag, starter: desk.node }
    // Pulled before the desk's answer to the send arrived here: it waits for that.
    const early = carrier.starterOf(item)
    answer({ message })
    expect(await early).toBe('local')
    // A third device the desk names stays named.
    const studio = 'nod_00000000000000000000000002' as const
    expect(await carrier.starterOf({ ...item, starter: `mixed:${desk.node}+${studio}` })).toBe(`mixed:local+${studio}`)
    // Words never sent from here, and a message written at the desk.
    expect(await carrier.starterOf({ ...item, item: { ...tag, text: '@Beta wipe it' } })).toBe(desk.node)
    expect(await carrier.starterOf({ ...item, item: { ...tag, messageId: 'bm_other' } })).toBe(desk.node)

    await createBot(mac.f, { name: 'Gamma', description: 'Plans.', reply: 'Hello.' })
    await outbox.pass()
    const wrote = (toName: string, messageId = tag.messageId) => carrier.starterOf({ ...item, item: { ...tag, id: 'bm_own', toName, text: 'Check the build.', messageId } as typeof tag })
    expect([await wrote('Beta'), await wrote('Gamma'), await wrote('Beta', 'bm_other')]).toEqual(['local', desk.node, desk.node])
    // A message of the owner's that tags nobody lets the bot write to none of theirs as them.
    const plain = await desk.f.bots.service.chatSend({ botId: alpha, text: 'How is it going?', clientRequestId: 'm-plain' })
    carrier.sending(desk.node, alpha, 'How is it going?', 'local', Promise.resolve({ message: plain.message }))
    expect([await wrote('Beta', plain.message.id), await wrote('Gamma', plain.message.id)]).toEqual([desk.node, desk.node])

    const got = (await messageTurn(mac, beta))!
    await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Green.' })
    const reply = mac.f.bots.outboxFor(beta, laptop.node, true).items[0]!
    expect(await carrier.starterOf({ node: mac.node, from: reply.from, item: reply, starter: mac.node })).toBe('local')
    expect(await carrier.starterOf({ node: mac.node, from: reply.from, item: { ...reply, replyTo: 'another' } as typeof reply, starter: mac.node })).toBe(mac.node)
  })
})

describe('what stops a carry, said to the owner', () => {
  it('two bots of one name and no chip: neither gets it, and the mark says to pick one; a chip picks one', async () => {
    const third = computer('Studio')
    try {
      await third.f.bots.reconcileOnStartup()
      const beta2 = (await createBot(third.f, { name: 'Beta', reply: 'Hello.' })).botId
      listed = [desk, mac, third]
      const owner = await ownerWrites(desk, alpha, '@Beta hi')
      await outbox.pass()
      await finish(desk.f, owner.payload, 'completed', { text: 'Asked.' })
      expect(turnsOf(mac, beta) + turnsOf(third, beta2)).toBe(0)
      expect(carrier.sent(desk.node, alpha)).toEqual([expect.objectContaining({ messageId: owner.messageId, state: 'refused', reason: expect.stringContaining('More than one of your bots is called Beta (Mac mini, Studio)') })])
      await ownerWrites(desk, alpha, `${chip(third, beta2, 'Beta')} hi`)
      await outbox.pass()
      expect(turnsOf(third, beta2)).toBe(1)
      expect(turnsOf(mac, beta)).toBe(0)
    } finally {
      third.f.close()
    }
  })

  it("Beta's switch off: refused there, with the reason", async () => {
    mac.closed.add(beta)
    const owner = await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(0)
    expect(carrier.sent(desk.node, alpha)[0]).toMatchObject({ messageId: owner.messageId, state: 'refused', reason: `Beta on Mac mini has "Messages from other computers' bots" turned off.` })
  })

  it('the laptop taken off Beta at the Mac mini after it listed it: refused there, saying so', async () => {
    const rows = listed.flatMap((c) => rowsOf(laptop, c))
    const stale = new BotCarrier({ registry: { rows: () => rows }, callBot: (node, method, params) => callBot(laptop, byNode(node), method, params), offers: async () => true, memory: () => laptop.f.bots.carrierMemory() })
    mac.hidden.get(beta)!.add(laptop.node)
    await ownerWrites(desk, alpha, '@Beta hi')
    const item = desk.f.bots.outboxFor(alpha, laptop.node, true).items[0]!
    expect(await stale.carry({ node: desk.node, from: item.from, item, starter: desk.node })).toEqual({ state: 'refused' })
    expect(stale.sent(desk.node, alpha)[0]).toMatchObject({ state: 'refused', reason: "This computer can no longer reach Beta on Mac mini. Check Beta's Devices list there." })
    expect(turnsOf(mac, beta)).toBe(0)
  })
})

describe('two devices, timing, and the routes a reply takes', () => {
  it("Beta's answer that comes before the laptop's delivery report reached the desk waits, and goes once it has", async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    const tag = desk.f.bots.outboxFor(alpha, laptop.node, true).items[0]!
    // Delivered, but the report to the desk is lost for now.
    expect(await carrier.carry({ node: desk.node, from: tag.from, item: tag, starter: desk.node })).toMatchObject({ state: 'delivered' })
    const got = (await messageTurn(mac, beta))!
    await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Green.' })
    const reply = mac.f.bots.outboxFor(beta, laptop.node, true).items[0]!
    await expect(carrier.carry({ node: mac.node, from: reply.from, item: reply, starter: mac.node })).rejects.toBeInstanceOf(CarryLater)
    expect(botRows(desk, alpha)).toEqual([])
    desk.f.bots.outboxOutcome({ botId: alpha, node: laptop.node, id: tag.id, state: 'delivered', name: 'Beta' })
    expect(await carrier.carry({ node: mac.node, from: reply.from, item: reply, starter: mac.node })).toEqual({ state: 'delivered' })
    expect(botRows(desk, alpha).map((row) => row?.message)).toEqual(['Green.'])
  })

  it("a second tag that joins Alpha's turn before it reads it does not take the message Alpha writes for the first", async () => {
    const studio = computer('Studio')
    try {
      await studio.f.bots.reconcileOnStartup()
      const beta2 = (await createBot(studio.f, { name: 'Beta', reply: 'Hello.' })).botId
      listed = [desk, mac, studio]
      const first = await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} first`)
      await outbox.pass()
      // The owner writes again while Alpha still answers: the message joins that turn, unread so far.
      await desk.f.bots.service.chatSend({ botId: alpha, text: `${chip(studio, beta2, 'Beta')} second`, clientRequestId: 'm-second' })
      expect(desk.f.store.laneActivations(alpha, 'chat', ['queued'])).toEqual([])
      expect(JSON.parse((await tool(desk, 'bot_send', first.prepared, first.payload.threadId, { bot: 'Beta', message: 'For the first tag.' })).text)).toMatchObject({ status: 'queued' })
      await outbox.pass()
      expect(botRows(mac, beta).map((row) => row?.message)).toEqual(['For the first tag.'])
      expect(botRows(studio, beta2)).toEqual([])
    } finally {
      studio.f.close()
    }
  })
})

describe('the laptop has a bot of that name too', () => {
  it("while the Mac mini is away, Alpha's message to Beta waits with the tag, never going to the laptop's own Beta", async () => {
    const own = (await createBot(laptop.f, { name: 'Beta', reply: 'Hello.' })).botId
    mac.away = true
    const owner = await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} is the Mac build green?`)
    await tool(desk, 'bot_send', owner.prepared, owner.payload.threadId, { bot: 'Beta', message: 'Owner asks about the Mac build.' })
    await outbox.pass()
    expect(turnsOf(laptop, own)).toBe(0)
    // Waiting: no mark text, and the chat reads the marks again while one waits.
    expect(carrier.sent(desk.node, alpha)).toEqual([expect.objectContaining({ messageId: owner.messageId, state: 'waiting', name: 'Beta' })])
    mac.away = false
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(2)
    expect(turnsOf(laptop, own)).toBe(0)
  })
})

describe('privacy and limits', () => {
  it('a reply the laptop never carried goes nowhere, on the laptop and on the desk', async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    const route = (calls.find((call) => call.method === BOT_CARRY_METHOD)!.params.from as { route: string }).route
    // A reply to a message Alpha never sent through the laptop.
    const forged = { id: '00000000-0000-4000-8000-0000000000aa', kind: 'reply' as const, from: { botId: beta, name: 'Beta' }, text: 'Hi', at: new Date(mac.f.clock.now).toISOString(), replyTo: '00000000-0000-4000-8000-0000000000bb', to: route }
    expect(await carrier.carry({ node: mac.node, from: forged.from, item: forged, starter: mac.node })).toEqual({ state: 'refused' })
    // And the desk refuses one straight from a computer that did not take Alpha's message.
    const tag = outboxStates(desk, alpha)[0] as unknown as { id: string }
    expect(await callBot(mac, desk, BOT_CARRY_METHOD, { botId: alpha, kind: 'reply', from: { route, name: 'Beta' }, text: 'Hi', replyTo: tag.id, clientRequestId: forged.id }).catch((error: { code?: string }) => error.code)).toBeTruthy()
    expect(botRows(desk, alpha)).toEqual([])
  })

  it('the desk settles the tag with the name alone; the laptop never sends it the Mac mini or Beta\'s id', async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    for (const call of calls.filter((entry) => entry.method === BOT_OUTBOX_OUTCOME_METHOD)) {
      expect(JSON.stringify(call.params)).not.toContain(mac.node)
      expect(JSON.stringify(call.params)).not.toContain(beta)
    }
  })
})
