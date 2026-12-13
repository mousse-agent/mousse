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
import { ownerChatTurn } from '../../src/mms/bots/activation/BotEngine'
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

const DAY = 24 * 60 * 60_000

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
    deviceLimit: () => 'accept_edits',
    deviceName: (node) => names.get(node),
    offerAccess: { open: (botId) => !c.closed.has(botId) }
  })
  let caller = ''
  c.methods = remoteBotMethods({
    bots: () => c.f.bots.service,
    deviceLimit: () => 'accept_edits',
    reach: { level: () => 'full', canReach: (botId: string) => !c.hidden.get(botId)?.has(caller) }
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

describe('a tag carried by a device that reaches both bots, with no messages before', () => {
  it('before: the laptop has no bot of that name and answers not_here, so the tag goes nowhere', async () => {
    outbox.close()
    outbox = laptopOutbox(false)
    await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} is the Mac build green?`)
    await outbox.pass()
    expect(await messageTurn(mac, beta)).toBeUndefined()
    expect(outboxStates(desk, alpha)).toMatchObject([{ kind: 'tag', state: 'waiting', declined: [laptop.node] }])
  })

  it("the owner's chip of Beta in Alpha's chat reaches Beta through the laptop, and Beta's answer reaches Alpha; the exchange ends there", async () => {
    const owner = await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} is the Mac build green?`)
    // The desk can't list Beta: the owner's message waits for the owner's other computers, the laptop among them.
    expect(rowsOf(laptop, desk)[0]).toMatchObject({ outbox: 1 })
    await outbox.pass()

    const got = (await messageTurn(mac, beta))!
    expect(got).toBeDefined()
    expect(ownerChatTurn(got.activation)).toBe(false)
    expect(got.activation.trigger).toMatchObject({ fromBot: { name: 'Alpha', chain: 1 }, owner: { limit: 'ask' } })
    expect(got.prepared.prompt.startsWith('<mousse_notice kind="bot_message"')).toBe(true)
    expect(got.prepared.prompt).toContain('A message that tags you was written in the chat of "Alpha"')
    expect(got.prepared.prompt).toContain('on another of their computers (carried here by Laptop)')
    expect(got.prepared.prompt).toContain('is the Mac build green?')
    // The Mac mini never learns the desk or Alpha's id: the sender is a route the laptop keeps.
    expect(got.prepared.prompt).not.toContain(desk.node)
    expect(got.prepared.prompt).not.toContain(alpha)
    // The desk learns Beta's name and which computer took it; the laptop's window shows no mark (delivered).
    expect(outboxStates(desk, alpha)).toMatchObject([{ kind: 'tag', state: 'delivered', toName: 'Beta', takenBy: laptop.node }])
    expect(carrier.sent(desk.node, alpha)).toEqual([{ messageId: owner.messageId, state: 'delivered', name: 'Beta', computer: 'Mac mini' }])

    // Beta answers Alpha by name: Alpha is reply-only for it, through the laptop.
    const listedForBeta = JSON.parse((await tool(mac, 'bot_list', got.prepared, got.payload.threadId, {})).text)
    expect(listedForBeta.bots).toEqual([expect.objectContaining({ name: 'Alpha', computer: 'Laptop', replyOnly: expect.objectContaining({ left: 3 }) })])
    const answer = await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Green since 9:00.' })
    expect(answer.isError, answer.text).toBeFalsy()
    expect(JSON.parse(answer.text)).toMatchObject({ status: 'queued', to: 'Alpha' })
    await finish(mac.f, got.payload, 'completed', { text: 'Answered.' })
    listed = [desk, mac]
    await outbox.pass()
    expect(botRows(desk, alpha)).toEqual([{ botId: expect.stringContaining(laptop.node), name: 'Beta', message: 'Green since 9:00.' }])
    const back = (await messageTurn(desk, alpha))!
    expect(back.prepared.prompt).toContain('carried here by Laptop')
    expect(ownerChatTurn(back.activation)).toBe(false)

    // A reply opens no new right: the exchange ends with the answers to the owner's tag, so two bots never loop past the
    // owner's exchange limit. Alpha can't write Beta back; the owner tags again for more.
    const again = await tool(desk, 'bot_send', back.prepared, back.payload.threadId, { bot: 'Beta', message: 'Thanks, noted.' })
    expect(again.isError).toBe(true)
    await outbox.pass()
    expect(botRows(mac, beta)).toEqual([])

    // Every carry went from the laptop, text only.
    const carries = calls.filter((call) => call.method === BOT_CARRY_METHOD)
    expect(carries.every((call) => call.from === 'Laptop')).toBe(true)
    for (const call of carries) {
      expect(Object.keys(call.params).sort()).toEqual(call.params.kind === 'reply' ? ['botId', 'clientRequestId', 'from', 'kind', 'replyTo', 'text'] : ['botId', 'clientRequestId', 'from', 'kind', 'text'])
      expect(Object.keys(call.params.from as object).sort()).toEqual(['name', 'route'])
    }
    // The desk and the Mac mini never called each other.
    expect(calls.some((call) => (call.from === 'Desk' && call.to === 'Mac mini') || (call.from === 'Mac mini' && call.to === 'Desk'))).toBe(false)
  })

  it('a plain @Beta typed without picking it is carried too, and Alpha may message Beta in the turn it started', async () => {
    const owner = await ownerWrites(desk, alpha, '@Beta is the Mac build green?')
    const sent = await tool(desk, 'bot_send', owner.prepared, owner.payload.threadId, { bot: 'Beta', message: 'Owner asks about the Mac build.' })
    expect(JSON.parse(sent.text)).toMatchObject({ status: 'queued', to: 'Beta' })
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(2)
    expect(botRows(mac, beta)).toEqual([{ botId: expect.any(String), name: 'Alpha', message: 'Owner asks about the Mac build.' }])
  })

  it('both bots on one computer: the tag stays there, nothing waits for the laptop', async () => {
    const gamma = (await createBot(desk.f, { name: 'Gamma', reply: 'Hello.' })).botId
    await ownerWrites(desk, alpha, `${chip(desk, gamma, 'Gamma')} please check.`)
    expect(outboxStates(desk, alpha)).toEqual([])
    await outbox.pass()
    expect(calls.filter((call) => call.method === BOT_CARRY_METHOD)).toEqual([])
  })

  it('a pull again, or a second carrier, delivers it once', async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    const item = desk.f.bots.outboxFor(alpha, laptop.node).items[0]!
    expect(await carrier.carry({ node: desk.node, from: item.from, item })).toEqual({ state: 'delivered', name: 'Beta' })
    expect(await carrier.carry({ node: desk.node, from: item.from, item })).toEqual({ state: 'delivered', name: 'Beta' })
    // Another device that reaches both carries the same message: one message there.
    const route = calls.find((call) => call.method === BOT_CARRY_METHOD)!.params
    const tablet = { node: newId('node') as NodeId, name: 'Tablet' } as Computer
    expect(await callBot(tablet, mac, BOT_CARRY_METHOD, { ...route, from: { route: '00000000-0000-4000-8000-0000000000ff', name: 'Alpha' } })).toMatchObject({ state: 'delivered', replayed: true })
    expect(turnsOf(mac, beta)).toBe(1)
  })
})

describe('one-way sharing', () => {
  it('the Mac mini also reaches Alpha and pulls the tag itself: Beta gets it once', async () => {
    desk.hidden.delete(alpha)
    const macOutbox = new RemoteBotOutbox({
      registry: { rows: () => rowsOf(mac, desk), onChange: () => () => undefined },
      callBot: (node, method, params) => callBot(mac, byNode(node), method, params),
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

  it('Beta is not shared with the laptop: the laptop does not list it and carries nothing', async () => {
    mac.hidden.get(beta)!.add(laptop.node)
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(0)
    expect(calls.filter((call) => call.method === BOT_CARRY_METHOD)).toEqual([])
    expect(outboxStates(desk, alpha)).toMatchObject([{ state: 'waiting', declined: [laptop.node] }])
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

  it('the Mac mini away: the tag waits on the desk, and goes once when it is back', async () => {
    mac.away = true
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    expect(outboxStates(desk, alpha)).toMatchObject([{ state: 'waiting', declined: [] }])
    mac.away = false
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(1)
    expect(outboxStates(desk, alpha)).toMatchObject([{ state: 'delivered' }])
  })

  it('a Mac mini too old to take it: not delivered, saying it needs a newer Mousse', async () => {
    mac.old = true
    const owner = await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    expect(carrier.sent(desk.node, alpha)).toEqual([expect.objectContaining({ messageId: owner.messageId, state: 'refused', reason: 'Mac mini needs a newer Mousse to take messages passed on by this computer.' })])
  })

  it("Beta's switch off: refused there, with the reason", async () => {
    mac.closed.add(beta)
    const owner = await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(0)
    expect(carrier.sent(desk.node, alpha)[0]).toMatchObject({ messageId: owner.messageId, state: 'refused', reason: `Beta on Mac mini has "Messages from other computers' bots" turned off.` })
  })

  it("Alpha's switch off: nothing waits for any computer", async () => {
    desk.closed.add(alpha)
    await ownerWrites(desk, alpha, '@Beta hi')
    expect(outboxStates(desk, alpha)).toEqual([])
  })

  it('the laptop taken off Beta at the Mac mini after it listed it: refused there, saying so', async () => {
    const rows = listed.flatMap((c) => rowsOf(laptop, c))
    const stale = new BotCarrier({ registry: { rows: () => rows }, callBot: (node, method, params) => callBot(laptop, byNode(node), method, params), offers: async () => true, memory: () => laptop.f.bots.carrierMemory() })
    mac.hidden.get(beta)!.add(laptop.node)
    await ownerWrites(desk, alpha, '@Beta hi')
    const item = desk.f.bots.outboxFor(alpha, laptop.node).items[0]!
    expect(await stale.carry({ node: desk.node, from: item.from, item })).toEqual({ state: 'refused' })
    expect(stale.sent(desk.node, alpha)[0]).toMatchObject({ state: 'refused', reason: "This computer can no longer reach Beta on Mac mini. Check Beta's Devices list there." })
    expect(turnsOf(mac, beta)).toBe(0)
  })
})

/** A second device of the owner that also lists Alpha and Beta, with its own carrier and `bots.db`. */
async function secondCarrier(name = 'Tablet') {
  const c = computer(name)
  await c.f.bots.reconcileOnStartup()
  const second = new BotCarrier({
    registry: { rows: () => listed.flatMap((other) => rowsOf(c, other)) },
    callBot: (node, method, params) => callBot(c, byNode(node), method, params),
    offers: async () => true,
    memory: () => c.f.bots.carrierMemory(),
    newId: () => '00000000-0000-4000-8000-0000000000ee'
  })
  return { c, second }
}

describe('two devices, timing, and the routes a reply takes', () => {
  it('two devices carry the same tag: only the first says delivered, so Beta\'s answer comes back through it', async () => {
    const { c: tablet, second } = await secondCarrier()
    try {
      await ownerWrites(desk, alpha, '@Beta hi')
      const item = desk.f.bots.outboxFor(alpha, laptop.node).items[0]!
      expect(await carrier.carry({ node: desk.node, from: item.from, item })).toEqual({ state: 'delivered', name: 'Beta' })
      // The tablet carries it too, and its report reaches the desk first: it says no, so takenBy stays free for the laptop.
      expect(await second.carry({ node: desk.node, from: item.from, item })).toEqual({ state: 'refused' })
      desk.f.bots.outboxOutcome({ botId: alpha, node: tablet.node, id: item.id, state: 'refused' })
      desk.f.bots.outboxOutcome({ botId: alpha, node: laptop.node, id: item.id, state: 'delivered', name: 'Beta' })
      expect(turnsOf(mac, beta)).toBe(1)
      const got = (await messageTurn(mac, beta))!
      expect((await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Green.' })).isError).toBeFalsy()
      await outbox.pass()
      expect(botRows(desk, alpha).map((row) => row?.message)).toEqual(['Green.'])
    } finally {
      tablet.f.close()
    }
  })

  it("Beta's answer that comes before the laptop's delivery report reached the desk waits, and goes once it has", async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    const tag = desk.f.bots.outboxFor(alpha, laptop.node).items[0]!
    // Delivered, but the report to the desk is lost for now.
    expect(await carrier.carry({ node: desk.node, from: tag.from, item: tag })).toMatchObject({ state: 'delivered' })
    const got = (await messageTurn(mac, beta))!
    await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Green.' })
    const reply = mac.f.bots.outboxFor(beta, laptop.node).items[0]!
    await expect(carrier.carry({ node: mac.node, from: reply.from, item: reply })).rejects.toBeInstanceOf(CarryLater)
    expect(botRows(desk, alpha)).toEqual([])
    desk.f.bots.outboxOutcome({ botId: alpha, node: laptop.node, id: tag.id, state: 'delivered', name: 'Beta' })
    expect(await carrier.carry({ node: mac.node, from: reply.from, item: reply })).toEqual({ state: 'delivered' })
    expect(botRows(desk, alpha).map((row) => row?.message)).toEqual(['Green.'])
  })

  it("Alpha's message to Beta follows its own turn's tag, when an earlier tag went to another Beta", async () => {
    const studio = computer('Studio')
    try {
      await studio.f.bots.reconcileOnStartup()
      const beta2 = (await createBot(studio.f, { name: 'Beta', reply: 'Hello.' })).botId
      listed = [desk, mac, studio]
      const first = await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} first`)
      await outbox.pass()
      await finish(desk.f, first.payload, 'completed', { text: 'Asked.' })
      const second = await ownerWrites(desk, alpha, `${chip(studio, beta2, 'Beta')} second`)
      expect(JSON.parse((await tool(desk, 'bot_send', second.prepared, second.payload.threadId, { bot: 'Beta', message: 'For the second tag.' })).text)).toMatchObject({ status: 'queued' })
      await outbox.pass()
      expect(botRows(studio, beta2).map((row) => row?.message)).toEqual(['For the second tag.'])
      expect(botRows(mac, beta)).toEqual([])
    } finally {
      studio.f.close()
    }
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

  it('a chip whose bot is no longer listed goes to no other bot of that name', async () => {
    const studio = computer('Studio')
    try {
      await studio.f.bots.reconcileOnStartup()
      const beta2 = (await createBot(studio.f, { name: 'Beta', reply: 'Hello.' })).botId
      listed = [desk, mac, studio]
      mac.hidden.get(beta)!.add(laptop.node)
      await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} hi`)
      await outbox.pass()
      expect(turnsOf(studio, beta2)).toBe(0)
      expect(turnsOf(mac, beta)).toBe(0)
    } finally {
      studio.f.close()
    }
  })

  it('each new mark tells the open chat at once', async () => {
    const marks: string[] = []
    const told = new BotCarrier({
      registry: { rows: () => listed.flatMap((c) => rowsOf(laptop, c)) },
      callBot: (node, method, params) => callBot(laptop, byNode(node), method, params),
      offers: async () => true,
      memory: () => laptop.f.bots.carrierMemory(),
      onMark: (node, botId) => marks.push(qualifyId(node, botId))
    })
    mac.closed.add(beta)
    await ownerWrites(desk, alpha, '@Beta hi')
    const item = desk.f.bots.outboxFor(alpha, laptop.node).items[0]!
    await told.carry({ node: desk.node, from: item.from, item })
    // Waiting as it goes, then refused there: the chat hears of each.
    expect(marks).toEqual([qualifyId(desk.node, alpha), qualifyId(desk.node, alpha)])
    expect(told.sent(desk.node, alpha)).toEqual([expect.objectContaining({ state: 'refused' })])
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

  it("a chip of the Mac mini's Beta Two is not taken by the laptop's Beta, whose name it begins with", async () => {
    const own = (await createBot(laptop.f, { name: 'Beta', reply: 'Hello.' })).botId
    const two = (await createBot(mac.f, { name: 'Beta Two', reply: 'Hello.' })).botId
    await ownerWrites(desk, alpha, `${chip(mac, two, 'Beta Two')} hi`)
    await outbox.pass()
    expect(turnsOf(mac, two)).toBe(1)
    expect(turnsOf(laptop, own)).toBe(0)
  })

  it("a chip of the Mac mini's Beta goes there, not to the laptop's own Beta; Alpha's message to Beta follows it", async () => {
    const own = (await createBot(laptop.f, { name: 'Beta', reply: 'Hello.' })).botId
    const owner = await ownerWrites(desk, alpha, `${chip(mac, beta, 'Beta')} is the Mac build green?`)
    expect(JSON.parse((await tool(desk, 'bot_send', owner.prepared, owner.payload.threadId, { bot: 'Beta', message: 'Owner asks about the Mac build.' })).text)).toMatchObject({ status: 'queued' })
    await outbox.pass()
    expect(turnsOf(mac, beta)).toBe(2)
    expect(turnsOf(laptop, own)).toBe(0)
    // A plain @Beta with no chip is the laptop's own Beta's, as before.
    await finish(desk.f, owner.payload, 'completed', { text: 'Asked.' })
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    expect(turnsOf(laptop, own)).toBe(1)
    expect(turnsOf(mac, beta)).toBe(2)
  })
})

describe('privacy and limits', () => {
  it('the desk takes a carried reply only for its message the same device delivered, 3 times, within 24 hours', async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    const tag = (desk.f.store.all("SELECT value FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'bot-outbox:*'", alpha) as Array<{ value: string }>).map((row) => JSON.parse(row.value) as { id: string })[0]!.id
    const reply = (n: number, from: Computer = laptop) => callBot(from, desk, BOT_CARRY_METHOD, { botId: alpha, kind: 'reply', from: { route: '00000000-0000-4000-8000-0000000000cc', name: 'Beta' }, text: `Reply ${n}.`, replyTo: tag, clientRequestId: `00000000-0000-4000-8000-00000000010${n}` })
    // Another device the desk lets reach Alpha, which did not carry the tag: refused by the takenBy check.
    const tablet = { node: newId('node') as NodeId, name: 'Tablet' } as Computer
    expect(await reply(9, tablet)).toMatchObject({ state: 'refused', reason: 'not_an_answer' })
    for (const n of [1, 2, 3]) expect(await reply(n)).toMatchObject({ state: 'delivered' })
    expect(await reply(4)).toMatchObject({ state: 'refused', reason: 'replies_spent' })
    // The same reply again is the same message, still once.
    expect(await reply(1)).toMatchObject({ state: 'delivered', replayed: true })
    expect(botRows(desk, alpha)).toHaveLength(3)
    desk.f.clock.now += DAY + 1
    expect(await reply(5)).toMatchObject({ state: 'refused' })
  })

  it("the laptop carries no reply to a carried reply", async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    const got = (await messageTurn(mac, beta))!
    await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Green.' })
    await outbox.pass()
    const carriedReply = calls.filter((call) => call.method === BOT_CARRY_METHOD).at(-1)!.params
    const routeB = (carriedReply.from as { route: string }).route
    const forged = { id: '00000000-0000-4000-8000-0000000000dd', kind: 'reply' as const, from: { botId: alpha, name: 'Alpha' }, text: 'Back.', at: new Date(desk.f.clock.now).toISOString(), replyTo: carriedReply.clientRequestId as string, to: routeB }
    expect(await carrier.carry({ node: desk.node, from: forged.from, item: forged })).toEqual({ state: 'refused' })
    expect(botRows(mac, beta)).toEqual([])
  })

  it('a reply the laptop never carried goes nowhere, on the laptop and on the desk', async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    const route = (calls.find((call) => call.method === BOT_CARRY_METHOD)!.params.from as { route: string }).route
    // A reply to a message Alpha never sent through the laptop.
    const forged = { id: '00000000-0000-4000-8000-0000000000aa', kind: 'reply' as const, from: { botId: beta, name: 'Beta' }, text: 'Hi', at: new Date(mac.f.clock.now).toISOString(), replyTo: '00000000-0000-4000-8000-0000000000bb', to: route }
    expect(await carrier.carry({ node: mac.node, from: forged.from, item: forged })).toEqual({ state: 'refused' })
    // And the desk refuses one straight from a computer that did not take Alpha's message.
    const tag = outboxStates(desk, alpha)[0] as unknown as { id: string }
    expect(await callBot(mac, desk, BOT_CARRY_METHOD, { botId: alpha, kind: 'reply', from: { route, name: 'Beta' }, text: 'Hi', replyTo: tag.id, clientRequestId: forged.id }).catch((error: { code?: string }) => error.code)).toBeTruthy()
    expect(botRows(desk, alpha)).toEqual([])
  })

  it('3 replies per message, within 24 hours', async () => {
    await ownerWrites(desk, alpha, '@Beta hi')
    await outbox.pass()
    const got = (await messageTurn(mac, beta))!
    for (const words of ['One.', 'Two.', 'Three.']) expect((await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: words })).isError).toBeFalsy()
    expect((await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Four.' })).isError).toBe(true)
    await outbox.pass()
    expect(botRows(desk, alpha).map((row) => row?.message)).toEqual(['One.', 'Two.', 'Three.'])
    mac.f.clock.now += DAY + 1
    expect((await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Alpha', message: 'Late.' })).isError).toBe(true)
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
