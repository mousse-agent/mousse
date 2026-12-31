/**
 * Replies and tags between bots on computers that don't share them with each other (`botOutbox.ts`), over two real bot
 * engines and `bots.db`s joined as Bridge joins them, as `botMessagesElsewhere.test.ts` does. The case it was built for:
 * Loki lives on animatrix-k and is not shared with the Mac mini; Orthivo lives on the Mac mini and is shared with
 * animatrix-k. Calls go only from animatrix-k to the Mac mini, through the Mac mini's real gate (`remoteBotMethods`),
 * and animatrix-k pulls what waits for it with the real watcher (`RemoteBotOutbox`).
 *
 * Rows:
 * - a reply: Loki writes first, Orthivo answers by name, it waits on the Mac mini and reaches Loki's chat as outside text
 * - limits: 3 replies per message, within 24 hours, on both computers; the same words again are a loop; text only
 * - the switch (About → Devices, "Messages from other computers' bots") turns it off on either side
 * - the owner's @Loki in Orthivo's chat reaches Loki; a bot alone never starts a chat with a bot not shared
 * - animatrix-k away: the messages wait, and come once it is back
 * - privacy: the Mac mini never lists Loki, reads only what the outcome says (a name), and no other computer pulls a reply
 */
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { otherComputersBots } from '../../src/mms/bridge/routed/otherComputersBots'
import { RemoteBotOutbox } from '../../src/mms/bridge/routed/RemoteBotOutbox'
import type { RemoteBotRow } from '../../src/mms/bridge/routed/RemoteBotRegistry'
import { statusRefusal, translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import type { ComputerStatus } from '../../src/shared/netEngine/computerStatus'
import type { OtherComputersBotsPort } from '../../src/mms/protocol/otherComputersBotsPort'
import { ownerChatTurn } from '../../src/mms/bots/activation/BotEngine'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { botMessageFrom } from '../../src/shared/bots/personal/botMessages'
import { BOT_OUTBOX_METHOD, BOT_OUTBOX_OUTCOME_METHOD } from '../../src/shared/bots/personal/botOutbox'
import { BOT_METHODS } from '../../src/shared/bots/personal/methodTable'
import { qualifyId } from '../../src/shared/threadRef'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

interface Computer {
  node: NodeId
  name: string
  f: BotFixture
  /** Its names for the other computers (Settings → Devices). */
  names?: Map<string, string>
  /** Its bots whose Devices leave the other computer out. */
  hidden: Set<string>
  /** Its bots whose "Messages from other computers' bots" switch is off. */
  closed: Set<string>
  methods: RpcMethod[]
  port?: OtherComputersBotsPort
}

let pc: Computer
let mac: Computer
let third: NodeId
/** animatrix-k's one status for the Mac mini: calls go only while it is online. */
let reach: ComputerStatus
/** animatrix-k's copy of the Mac mini's feed is away (no session). */
let away = false
/** Every call animatrix-k made to the Mac mini: method and params. */
let calls: Array<{ method: string; params: Record<string, unknown> }>
let loki: string
let orthivo: string
let outbox: RemoteBotOutbox

function statusOf(kind: ComputerStatus['kind']): ComputerStatus {
  return { kind, since: 0, links: { out: kind === 'online' ? 'ready' : 'down', in: false }, facts: { calls: true, accepted: true }, revision: 1 } as ComputerStatus
}

function computer(name: string): Computer {
  const c = { node: newId('node') as NodeId, name, hidden: new Set<string>(), closed: new Set<string>() } as Computer
  c.f = botFixture({
    otherComputersBots: () => c.port,
    // Settings → Devices's name for another computer, as Bridge gives it.
    deviceName: (node) => c.names?.get(node),
    offerAccess: { open: (botId) => !c.closed.has(botId) }
  })
  c.methods = remoteBotMethods({
    bots: () => c.f.bots.service,
    reach: { canReach: (botId) => !c.hidden.has(botId) }
  })
  return c
}

/** A bot call from `from` to `to`, as the dispatcher there runs it and as `callBot` here fails it. */
async function callBot(from: Computer, to: Computer, name: string, params: Record<string, unknown>, node: NodeId = from.node): Promise<unknown> {
  if (from === pc) calls.push({ method: name, params })
  const context = { caller: { node, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  const refused = statusRefusal(reach, { node: to.node, name: to.name })
  if (refused) throw refused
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

/** `from`'s copy of `to`'s bots feed: the bots `to` lets it reach, with what waits for it (`outbox`). */
function rowsOf(from: Computer, to: Computer): RemoteBotRow[] {
  return to.f.bots.service.list().bots.filter((bot) => !to.hidden.has(bot.id)).map((bot) => {
    const waiting = to.f.bots.outboxWaiting(bot.id, from.node)
    return {
      ...bot, id: qualifyId(to.node, bot.id), botId: bot.id, node: to.node, computerName: to.name, readSeq: 0, telling: { attention: [] },
      ...(waiting ? { outbox: waiting } : {}),
      ...(from === pc && away ? { offline: true as const } : {})
    } as unknown as RemoteBotRow
  })
}

function join(from: Computer, to: Computer): OtherComputersBotsPort {
  return otherComputersBots({
    registry: { rows: () => rowsOf(from, to), reach: () => [{ node: to.node, name: to.name, state: 'live' as const, bots: rowsOf(from, to).length }] },
    // The Mac mini never calls animatrix-k: a bot there reaches only what animatrix-k shares with it, and Loki isn't.
    callBot: async (_node, method, params) => callBot(from, to, method, params),
    offers: async () => true,
    version: async (_node, method) => BOT_METHODS[method as keyof typeof BOT_METHODS]?.remote?.version ?? 1,
    enabled: () => true
  })
}

beforeEach(async () => {
  reach = statusOf('online')
  away = false
  calls = []
  pc = computer('animatrix-k')
  mac = computer("Avarnic's Mac mini")
  third = newId('node') as NodeId
  pc.port = join(pc, mac)
  mac.port = join(mac, pc)
  await pc.f.bots.reconcileOnStartup()
  await mac.f.bots.reconcileOnStartup()
  loki = (await createBot(pc.f, { name: 'Loki', description: 'Watch the builds.', reply: 'Hello.' })).botId
  orthivo = (await createBot(mac.f, { name: 'Orthivo', description: 'Run the Mac.', reply: 'Hello.' })).botId
  // Loki's Devices leave the Mac mini out; Orthivo is shared with animatrix-k.
  pc.hidden.add(loki)
  outbox = new RemoteBotOutbox({
    registry: { rows: () => rowsOf(pc, mac), onChange: () => () => undefined },
    callBot: (_node, method, params) => callBot(pc, mac, method, params),
    starterOf: (node) => node,
    receive: (input) => pc.f.bots.receiveOutboxItem(input),
    enabled: () => true
  })
})
afterEach(() => {
  outbox.close()
  pc.f.close()
  mac.f.close()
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

async function chat(c: Computer, botId: string, text: string, id: string) {
  await c.f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = c.f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(c.f, activation.id)) }
}

async function messageTurn(c: Computer, botId: string) {
  await flush()
  const activation = c.f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
  return { activation, ...(await start(c.f, activation.id)) }
}

const rows = (c: Computer, botId: string, prefix: string) => chatOf(c.f, botId).filter((message) => message.id.startsWith(prefix))
/** What became of each message bot `botId` of `c` kept waiting, oldest first. */
const outboxStates = (c: Computer, botId: string) => (c.f.store.all("SELECT value FROM bot_memory_state WHERE bot_id = ? AND key GLOB 'bot-outbox:*'", botId) as Array<{ value: string }>)
  .map((row) => JSON.parse(row.value) as { kind: string; state: string; toName: string; seq: number }).sort((a, b) => a.seq - b.seq)
/** No Mousse line about these messages in either chat: the bots' own messages say it. */
const noLines = () => {
  expect(rows(mac, orthivo, 'bm_botout_')).toEqual([])
  expect(rows(pc, loki, 'bm_bottag_')).toEqual([])
}
const fromOrthivo = () => rows(pc, loki, 'bm_botmsg_').map((row) => botMessageFrom(row))

/** Loki writes Orthivo first, and Orthivo's turn that message started runs. */
async function lokiWrites(message = 'Is the Mac build green?') {
  const turn = await chat(pc, loki, 'Ask Orthivo about the Mac build.', `m-${Math.random()}`)
  const sent = await tool(pc, 'bot_send', turn.prepared, turn.payload.threadId, { bot: 'Orthivo', message })
  expect(sent.isError, sent.text).toBeFalsy()
  await finish(pc.f, turn.payload, 'completed', { text: 'Asked Orthivo.' })
  return messageTurn(mac, orthivo)
}

describe('a reply to a bot that is not shared with this computer', () => {
  it('Orthivo answers Loki by name: it waits on the Mac mini, animatrix-k pulls it, and it lands in Loki\'s chat as outside text', async () => {
    const got = await lokiWrites()
    // Before this change the Mac mini refused it: Loki isn't listed there.
    expect(mac.port!.list().bots).toEqual([])
    const listed = JSON.parse((await tool(mac, 'bot_list', got.prepared, got.payload.threadId, {})).text)
    expect(listed.bots).toEqual([expect.objectContaining({ name: 'Loki', computer: 'animatrix-k', replyOnly: { left: 3, until: expect.any(String) } })])

    const answer = await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Loki', message: 'Green since 9:00.' })
    expect(answer.isError, answer.text).toBeFalsy()
    expect(JSON.parse(answer.text)).toMatchObject({ status: 'queued', to: 'Loki', note: expect.stringContaining('waits here until animatrix-k picks it up') })
    expect(outboxStates(mac, orthivo)).toMatchObject([{ kind: 'reply', state: 'waiting', toName: 'Loki' }])
    // The Mac mini's feed tells animatrix-k one waits for it, and no other computer.
    expect(rowsOf(pc, mac)[0]).toMatchObject({ outbox: 1 })
    expect(mac.f.bots.outboxWaiting(orthivo, third)).toBe(0)

    await outbox.pass()
    expect(fromOrthivo()).toEqual([{ botId: qualifyId(mac.node, orthivo), name: 'Orthivo', message: 'Green since 9:00.' }])
    const turn = await messageTurn(pc, loki)
    // Outside text, never the owner's words: no owner mark, held to the strictest limit, and a fresh exchange.
    expect(turn.activation.trigger).toMatchObject({ kind: 'manual', fromBot: { botId: qualifyId(mac.node, orthivo), name: 'Orthivo', chain: 1 }, starter: mac.node })
    expect(turn.activation.trigger).not.toHaveProperty('ownerBot')
    expect(ownerChatTurn(turn.activation)).toBe(false)
    expect(turn.prepared.prompt.startsWith('<mousse_notice kind="bot_message"')).toBe(true)
    expect(turn.prepared.prompt).toContain(`on their computer Avarnic's Mac mini`)
    // Delivered, with no Mousse line in either chat; nothing waits any more.
    expect(outboxStates(mac, orthivo)).toMatchObject([{ state: 'delivered' }])
    noLines()
    expect(rowsOf(pc, mac)[0]).not.toHaveProperty('outbox')
    // Loki answers through the normal path, which opens a new reply to Orthivo there.
    const back = await tool(pc, 'bot_send', turn.prepared, turn.payload.threadId, { bot: 'Orthivo', message: 'Thanks, logging it.' })
    expect(back.isError, back.text).toBeFalsy()
    expect(rows(mac, orthivo, 'bm_botmsg_')).toHaveLength(2)
  })
})

describe("the @ list across computers: bots the Mac mini already knows", () => {
  const lokiHere = () => ({ id: qualifyId(pc.node, loki), name: 'Loki', computer: 'animatrix-k' })
  /** The owner's message in Orthivo's chat with Loki picked from the `@` list: its tag carries Loki's id there. */
  const tagLoki = (words: string, id: string) => chat(mac, orthivo, `[@Loki](mousse://bot/${qualifyId(pc.node, loki)}) ${words}`, id)
  /** Loki writes Orthivo, and Orthivo's turn for it ends: the Mac mini now knows Loki. */
  const lokiKnown = async (message?: string) => {
    const got = await lokiWrites(message)
    await finish(mac.f, got.payload, 'completed', { text: 'Noted.' })
  }
  const ownerRow = (id: string) => chatOf(mac.f, orthivo).find((row) => row.clientRequestId === id || row.id === id)

  it.each([1000, 0])('a late delivery of an older message keeps a newer refusal (%i ms apart)', async (gap) => {
    await lokiKnown()
    reach = statusOf('offline')
    const turn1 = await tagLoki('first', 'm1')
    const [first] = mac.f.bots.outboxFor(orthivo, pc.node, true).items
    await finish(mac.f, turn1.payload, 'completed', { text: 'Ok.' })
    mac.f.clock.now += gap
    await tagLoki('second', 'm2')
    const second = mac.f.bots.outboxFor(orthivo, pc.node, true).items.find((item) => item.id !== first!.id)!
    mac.f.bots.outboxOutcome({ botId: orthivo, node: pc.node, id: second.id, state: 'refused' })
    mac.f.bots.outboxOutcome({ botId: orthivo, node: pc.node, id: first!.id, state: 'delivered', name: 'Loki' })
    expect(mac.f.bots.reachable(orthivo).bots).toEqual([])
  })
})

describe('what waits of work that other devices had a part in', () => {
  it('names them to the computer that pulls it, waits for none that would not look at the names, and may stay here', async () => {
    const got = await lokiWrites()
    await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Loki', message: 'Green.' })
    const { host } = mac.f.bots as unknown as { host: Pick<BotEngineHost, 'namesFor'> }
    host.namesFor = () => [third]
    expect(mac.f.bots.outboxFor(orthivo, pc.node, true).items).toMatchObject([{ startedFrom: [third] }])
    expect(await callBot(pc, mac, BOT_OUTBOX_METHOD, { botId: orthivo, readsStarters: true })).toMatchObject({ items: [{ startedFrom: [third] }] })
    // A Mousse from before this doesn't say that it reads them.
    expect(await callBot(pc, mac, BOT_OUTBOX_METHOD, { botId: orthivo })).toEqual({ items: [] })
    // One of the devices has Full here no more.
    host.namesFor = () => undefined
    expect(mac.f.bots.outboxFor(orthivo, pc.node, true).items).toEqual([])
  })
})

describe('privacy', () => {
  it('the Mac mini never lists Loki, and only animatrix-k may pull or settle a reply for it', async () => {
    const got = await lokiWrites()
    await tool(mac, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Loki', message: 'Green.' })
    expect(mac.port!.list().bots.map((bot) => bot.name)).toEqual([])
    // Another computer of the owner that reaches Orthivo pulls nothing for Loki and can't settle it.
    expect(await callBot(pc, mac, BOT_OUTBOX_METHOD, { botId: orthivo }, third)).toEqual({ items: [] })
    const id = mac.f.bots.outboxFor(orthivo, pc.node, true).items[0]!.id
    await expect(callBot(pc, mac, BOT_OUTBOX_OUTCOME_METHOD, { botId: orthivo, id, state: 'delivered', clientRequestId: id }, third)).rejects.toBeTruthy()
    // A computer Orthivo isn't shared with can't pull at all.
    mac.hidden.add(orthivo)
    await expect(callBot(pc, mac, BOT_OUTBOX_METHOD, { botId: orthivo })).rejects.toMatchObject({ code: 'stream_unknown' })
    mac.hidden.delete(orthivo)
    await outbox.pass()
    expect(mac.port!.list().bots.map((bot) => bot.name)).toEqual([])
    // Every call went from animatrix-k to the Mac mini; what animatrix-k said back is the outcome alone.
    for (const call of calls.filter((entry) => entry.method === BOT_OUTBOX_OUTCOME_METHOD)) expect(Object.keys(call.params).sort()).toEqual(['botId', 'clientRequestId', 'id', 'state'])
  })
})
