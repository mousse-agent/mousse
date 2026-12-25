/**
 * A bot answers a thread of another computer that messaged it, when its own computer can't reach that computer's threads
 * (paired one way: animatrix-k uses the Mac mini, never the other way round). Two real bot engines and `bots.db`s joined
 * as Bridge joins them, as `botReplyChannel.test.ts` does: calls go only from animatrix-k to the Mac mini, through the Mac
 * mini's real gate (`remoteBotMethods`), and animatrix-k pulls what waits for it with the real watcher (`RemoteBotOutbox`).
 *
 * The case it was built for: the "Plus architecture and scalability" thread on animatrix-k asked Mouskey on the Mac mini
 * for its notes. Mouskey could not answer: the Mac mini's thread_send to animatrix-k was refused (computer_not_used),
 * so it told its owner to change Settings → Devices instead.
 *
 * Rows:
 * - the answer waits on the Mac mini, animatrix-k pulls it and gives it to that thread as a note that asks for attention
 * - limits: only a thread that messaged the bot, 3 answers per message, within 24 hours, checked on both computers;
 *   the same words again are a loop; a retry is the same answer; only the computer the thread is on pulls it
 * - the bots switch ("Messages from other computers' bots") does not hold it: the owner's own thread chose to ask
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { otherComputersBots } from '../../src/mms/bridge/routed/otherComputersBots'
import { RemoteBotOutbox } from '../../src/mms/bridge/routed/RemoteBotOutbox'
import type { RemoteBotRow } from '../../src/mms/bridge/routed/RemoteBotRegistry'
import type { OtherComputersBotsPort } from '../../src/mms/protocol/otherComputersBotsPort'
import { BOT_METHODS } from '../../src/shared/bots/personal/methodTable'
import { qualifyId } from '../../src/shared/threadRef'
import { botFixture, createBot, flush, start, type BotFixture } from './botFixture'

const THREAD = '35ba8355-552e-4efd-b3ae-a03012c40fb4'

interface Computer {
  node: NodeId
  name: string
  f: BotFixture
  closed: Set<string>
  methods: RpcMethod[]
  port?: OtherComputersBotsPort
  /** Its names for the other computers (Settings → Devices). */
  names?: Map<string, string>
  /** The answers its threads got (`threadReply`), in order. */
  replies: Array<{ threadId: string; id: string; from: { name: string; computer?: string }; text: string }>
  /** Its threads that are gone. */
  gone: Set<string>
}

let pc: Computer
let mac: Computer
let mouskey: string
let outbox: RemoteBotOutbox
/** Every pull animatrix-k made of the Mac mini: the calling node. */
let pulls: string[]

function computer(name: string): Computer {
  const c = { node: newId('node') as NodeId, name, closed: new Set<string>(), replies: [], gone: new Set<string>() } as unknown as Computer
  c.f = botFixture({
    otherComputersBots: () => c.port,
    // Settings → Devices's name for another computer, as Bridge gives it.
    deviceName: (node) => c.names?.get(node),
    deviceLimit: () => 'accept_edits',
    offerAccess: { open: (botId) => !c.closed.has(botId) },
    threadReply: (input) => {
      if (c.gone.has(input.threadId)) return false
      if (!c.replies.some((reply) => reply.id === input.id)) c.replies.push(input)
      return true
    }
  })
  c.methods = remoteBotMethods({
    bots: () => c.f.bots.service,
    deviceLimit: () => 'accept_edits',
    reach: { level: () => 'full', canReach: () => true }
  })
  return c
}

async function callBot(from: Computer, to: Computer, method: string, params: Record<string, unknown>): Promise<unknown> {
  if (method === 'bots.botMessage.outbox') pulls.push(from.node)
  const context = { caller: { node: from.node, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  const entry = to.methods.find((candidate) => candidate.method === method)!
  const valid = entry.validate ? entry.validate(params) : params
  entry.authorize?.(valid, context)
  await entry.authorizeNew?.(valid, context)
  return entry.handle(valid, context)
}

function rowsOf(from: Computer, to: Computer): RemoteBotRow[] {
  return to.f.bots.service.list().bots.map((bot) => {
    const waiting = to.f.bots.outboxWaiting(bot.id, from.node)
    return { ...bot, id: qualifyId(to.node, bot.id), botId: bot.id, node: to.node, computerName: to.name, readSeq: 0, telling: { attention: [] }, ...(waiting ? { outbox: waiting } : {}) } as unknown as RemoteBotRow
  })
}

beforeEach(async () => {
  pulls = []
  pc = computer('animatrix-k')
  mac = computer("Avarnic's Mac mini")
  // animatrix-k reaches the Mac mini's bots; the Mac mini never calls animatrix-k.
  pc.port = otherComputersBots({
    registry: { rows: () => rowsOf(pc, mac), reach: () => [{ node: mac.node, name: mac.name, state: 'live' as const, bots: 1 }] },
    callBot: async (_node, method, params) => callBot(pc, mac, method, params),
    offers: async () => true,
    version: async (_node, method) => BOT_METHODS[method as keyof typeof BOT_METHODS]?.remote?.version ?? 1,
    enabled: () => true
  })
  // The Mac mini reaches none of animatrix-k's bots, yet knows its name and the Mousse it said it runs.
  mac.names = new Map([[pc.node, 'animatrix-k']])
  mac.port = otherComputersBots({
    registry: { rows: () => [], reach: () => [] },
    callBot: async () => { throw new Error('The Mac mini never calls animatrix-k.') },
    offers: async () => false,
    enabled: () => true,
    versionOf: (node) => (node === pc.node ? '0.1.4' : undefined)
  })
  await pc.f.bots.reconcileOnStartup()
  await mac.f.bots.reconcileOnStartup()
  mouskey = (await createBot(mac.f, { name: 'Mouskey', description: 'Keep my notes.', reply: 'Hello.' })).botId
  outbox = new RemoteBotOutbox({
    registry: { rows: () => rowsOf(pc, mac), onChange: () => () => undefined },
    callBot: (_node, method, params) => callBot(pc, mac, method, params),
    receive: (input) => pc.f.bots.receiveOutboxItem(input),
    enabled: () => true
  })
})
afterEach(() => {
  outbox.close()
  pc.f.close()
  mac.f.close()
})

/** The thread on animatrix-k, in a turn its person started, messages Mouskey, and the turn that starts on the Mac mini runs. */
async function threadAsks(requestKey = 'thread_send:plus:k1', thread = THREAD) {
  const asked = await pc.f.runs.dispatch({ kind: 'send', starter: 'local', threadId: thread, clientRequestId: `gui:${requestKey}`, source: 'gui' })
  if (asked.status !== 'accepted') throw new Error(asked.status)
  pc.f.runs.markStarting(asked.runId)
  pc.f.runs.markRunning(asked.runId)
  const sent = await pc.f.bots.tools.jobs!.messageElsewhere!(mac.node, mouskey, thread, 'local', { message: 'Send me your notes on the 7 Plus topics.', title: 'Plus architecture and scalability', requestKey })
  expect(sent.replayed).toBe(false)
  await flush()
  const activation = mac.f.store.listActivations(mouskey).find((row) => row.idempotencyKey.startsWith(`threadmsg:${qualifyId(pc.node, thread)}:`) && row.status === 'running')!
  return { activation, ...(await start(mac.f, activation.id)) }
}

const answer = (activationId: string, text: string, requestKey = `k-${Math.random()}`, thread = THREAD) =>
  mac.f.bots.tools.jobs!.replyElsewhere!(mouskey, activationId, qualifyId(pc.node, thread), { message: text, requestKey, computer: 'animatrix-k' })

describe('limits', () => {
  it('animatrix-k gives an answer only to the thread that sent the message, and only from the bot it went to', async () => {
    const turn = await threadAsks()
    answer(turn.activation.id, 'Notes.')
    const item = mac.f.bots.outboxFor(mouskey, pc.node).items[0]!
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: item.from, item: { ...item, thread: 'another-thread' } })).toEqual({ state: 'refused' })
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: { botId: 'bot-0123456789ab', name: 'Other' }, item: { ...item, from: { botId: 'bot-0123456789ab', name: 'Other' } } })).toEqual({ state: 'refused' })
    expect(await pc.f.bots.receiveOutboxItem({ node: newId('node'), from: item.from, item })).toEqual({ state: 'refused' })
    expect(pc.replies).toEqual([])
  })
})
