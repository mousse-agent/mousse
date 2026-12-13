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
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

const DAY = 24 * 60 * 60_000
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
    registry: { rows: () => rowsOf(pc, mac), reach: () => [{ node: mac.node, name: mac.name, feed: { kind: 'live' }, bots: 1 }] },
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

/** The thread on animatrix-k messages Mouskey, and the turn it starts on the Mac mini runs. */
async function threadAsks(requestKey = 'thread_send:plus:k1', thread = THREAD) {
  const sent = await pc.f.bots.tools.jobs!.messageElsewhere!(mac.node, mouskey, thread, { message: 'Send me your notes on the 7 Plus topics.', title: 'Plus architecture and scalability', requestKey })
  expect(sent.replayed).toBe(false)
  await flush()
  const activation = mac.f.store.listActivations(mouskey).find((row) => row.idempotencyKey.startsWith(`threadmsg:${qualifyId(pc.node, thread)}:`) && row.status === 'running')!
  return { activation, ...(await start(mac.f, activation.id)) }
}

const answer = (activationId: string, text: string, requestKey = `k-${Math.random()}`, thread = THREAD) =>
  mac.f.bots.tools.jobs!.replyElsewhere!(mouskey, activationId, qualifyId(pc.node, thread), { message: text, requestKey, computer: 'animatrix-k' })

describe('an answer to a thread of a computer that this one does not reach', () => {
  it('waits on the Mac mini, animatrix-k pulls it over its link and gives it to that thread', async () => {
    const turn = await threadAsks()
    // The bot is told it can answer even though its computer can't reach animatrix-k.
    expect(turn.prepared.prompt).toContain("even when this computer can't reach that one, your answer goes back over the link this message came in on")
    // It reads which computer sent it, and the Mousse that computer runs.
    expect(turn.prepared.prompt).toContain('Sent from animatrix-k (Mousse 0.1.4).')
    expect(answer(turn.activation.id, 'Database: hosted Supabase for v1.')).toMatchObject({ queued: true, replayed: false, left: 2 })
    // The Mac mini's feed tells animatrix-k one answer waits for it, and no other computer.
    expect(rowsOf(pc, mac)[0]).toMatchObject({ outbox: 1 })
    expect(mac.f.bots.outboxWaiting(mouskey, newId('node'))).toBe(0)
    await outbox.pass()
    expect(pc.replies).toEqual([{ threadId: THREAD, id: expect.any(String), from: { name: 'Mouskey', computer: "Avarnic's Mac mini" }, text: 'Database: hosted Supabase for v1.' }])
    expect(mac.f.bots.outboxWaiting(mouskey, pc.node)).toBe(0)
    expect(pulls.every((node) => node === pc.node)).toBe(true)
  })

  it('a retry under the same key is the same answer, and a pull again delivers it once', async () => {
    const turn = await threadAsks()
    expect(answer(turn.activation.id, 'Notes.', 'k1')).toMatchObject({ replayed: false })
    expect(answer(turn.activation.id, 'Notes.', 'k1')).toMatchObject({ replayed: true })
    const item = mac.f.bots.outboxFor(mouskey, pc.node).items[0]!
    expect(item).toMatchObject({ kind: 'thread_reply', thread: THREAD })
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: item.from, item })).toEqual({ state: 'delivered' })
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: item.from, item })).toEqual({ state: 'delivered' })
    expect(pc.replies).toHaveLength(1)
  })

  it('the same request key with other words or another thread is refused, never told it went', async () => {
    const turn = await threadAsks()
    expect(answer(turn.activation.id, 'Notes.', 'k1')).toMatchObject({ replayed: false })
    expect(() => answer(turn.activation.id, 'Other notes.', 'k1')).toThrow('already used for another answer')
    expect(() => answer(turn.activation.id, 'Notes.', 'k1', 'another-thread')).toThrow('already used for another answer')
    expect(mac.f.bots.outboxWaiting(mouskey, pc.node)).toBe(1)
  })

  it('a message that did not go, sent again later, gets its answers for 24 hours from when it went', async () => {
    const offline = pc.port!
    pc.port = { ...offline, threadMessage: async () => { throw Object.assign(new Error('offline'), { code: 'computer_offline' }) } }
    await expect(pc.f.bots.tools.jobs!.messageElsewhere!(mac.node, mouskey, THREAD, { message: 'Notes please.', title: 'Plus', requestKey: 'thread_send:plus:late' })).rejects.toThrow('offline')
    pc.port = offline
    pc.f.clock.now += DAY + 1
    mac.f.clock.now += DAY + 1
    const turn = await threadAsks('thread_send:plus:late')
    answer(turn.activation.id, 'Here they are.')
    await outbox.pass()
    expect(pc.replies.map((reply) => reply.text)).toEqual(['Here they are.'])
  })

  it('a message that went keeps its window when it is sent again: an answer pulled after 24 hours from it is refused', async () => {
    const turn = await threadAsks('thread_send:plus:kept')
    answer(turn.activation.id, 'Here they are.')
    pc.f.clock.now += DAY - 60_000
    // The thread's retry of the same message (its reply lost): the same message there, and no new window here.
    expect(await pc.f.bots.tools.jobs!.messageElsewhere!(mac.node, mouskey, THREAD, { message: 'Send me your notes on the 7 Plus topics.', title: 'Plus architecture and scalability', requestKey: 'thread_send:plus:kept' })).toMatchObject({ replayed: true })
    pc.f.clock.now += 120_000
    await outbox.pass()
    expect(pc.replies).toEqual([])
  })

  it('the bots switch does not hold it: the owner\'s own thread asked', async () => {
    mac.closed.add(mouskey)
    pc.closed.add(mouskey)
    const turn = await threadAsks()
    expect(answer(turn.activation.id, 'Notes.')).toMatchObject({ queued: true })
    await outbox.pass()
    expect(pc.replies.map((reply) => reply.text)).toEqual(['Notes.'])
  })
})

describe('limits', () => {
  it('only a thread that messaged the bot: no right for another thread of that computer, nor one of a third computer', async () => {
    const turn = await threadAsks()
    expect(answer(turn.activation.id, 'Hi.', 'k-other', 'another-thread')).toBeUndefined()
    expect(mac.f.bots.tools.jobs!.replyElsewhere!(mouskey, turn.activation.id, qualifyId(newId('node'), THREAD), { message: 'Hi.', requestKey: 'k-third' })).toBeUndefined()
    expect(mac.f.bots.outboxWaiting(mouskey, pc.node)).toBe(0)
  })

  it('3 answers per message; a 4th is refused on the Mac mini, and animatrix-k refuses one it never allowed', async () => {
    const turn = await threadAsks()
    for (const words of ['One.', 'Two.', 'Three.']) expect(answer(turn.activation.id, words)).toMatchObject({ queued: true })
    expect(() => answer(turn.activation.id, 'Four.')).toThrow("already answered that thread's message 3 times")
    await outbox.pass()
    expect(pc.replies.map((reply) => reply.text)).toEqual(['One.', 'Two.', 'Three.'])
    // A 4th the Mac mini would let through anyway: animatrix-k counts its own.
    const replyTo = (pc.f.store.all("SELECT key FROM bot_memory_state WHERE key GLOB 'thread-sent:*'")[0] as { key: string }).key.slice('thread-sent:'.length)
    const item = { id: '00000000-0000-4000-8000-000000000004', kind: 'thread_reply' as const, from: { botId: mouskey, name: 'Mouskey' }, text: 'Four.', at: new Date(mac.f.clock.now).toISOString(), replyTo, thread: THREAD }
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: item.from, item })).toEqual({ state: 'refused' })
    expect(pc.replies).toHaveLength(3)
  })

  it('a new message from the thread opens 3 more', async () => {
    const turn = await threadAsks()
    for (const words of ['One.', 'Two.', 'Three.']) answer(turn.activation.id, words)
    await finish(mac.f, turn.payload, 'completed', { text: 'Sent my notes.' })
    const again = await threadAsks('thread_send:plus:k2')
    expect(answer(again.activation.id, 'Four.')).toMatchObject({ queued: true, left: 2 })
  })

  it('within 24 hours of the message only, on both computers', async () => {
    const turn = await threadAsks()
    const replyTo = (pc.f.store.all("SELECT key FROM bot_memory_state WHERE key GLOB 'thread-sent:*'")[0] as { key: string }).key.slice('thread-sent:'.length)
    mac.f.clock.now += DAY + 1
    pc.f.clock.now += DAY + 1
    expect(answer(turn.activation.id, 'Late.')).toBeUndefined()
    const item = { id: '00000000-0000-4000-8000-000000000005', kind: 'thread_reply' as const, from: { botId: mouskey, name: 'Mouskey' }, text: 'Late.', at: new Date(mac.f.clock.now).toISOString(), replyTo, thread: THREAD }
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: item.from, item })).toEqual({ state: 'refused' })
    expect(pc.replies).toEqual([])
  })

  it('animatrix-k gives an answer only to the thread that sent the message, and only from the bot it went to', async () => {
    const turn = await threadAsks()
    answer(turn.activation.id, 'Notes.')
    const item = mac.f.bots.outboxFor(mouskey, pc.node).items[0]!
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: item.from, item: { ...item, thread: 'another-thread' } })).toEqual({ state: 'refused' })
    expect(await pc.f.bots.receiveOutboxItem({ node: mac.node, from: { botId: 'bot-0123456789ab', name: 'Other' }, item: { ...item, from: { botId: 'bot-0123456789ab', name: 'Other' } } })).toEqual({ state: 'refused' })
    expect(await pc.f.bots.receiveOutboxItem({ node: newId('node'), from: item.from, item })).toEqual({ state: 'refused' })
    expect(pc.replies).toEqual([])
  })

  it('a thread that is gone takes none, and the answer is refused', async () => {
    const turn = await threadAsks()
    answer(turn.activation.id, 'Notes.')
    pc.gone.add(THREAD)
    await outbox.pass()
    expect(pc.replies).toEqual([])
    expect(mac.f.bots.outboxWaiting(mouskey, pc.node)).toBe(0)
  })

  it('the same words again within the hour are a loop; too long is refused', async () => {
    const turn = await threadAsks()
    answer(turn.activation.id, 'Notes.')
    expect(() => answer(turn.activation.id, 'Notes.')).toThrow('already sent that thread this same answer')
    expect(() => answer(turn.activation.id, 'x'.repeat(41 * 1024))).toThrow('at most 40 KiB')
  })
})
