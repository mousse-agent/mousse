/**
 * Messages between the owner's bots on different computers (`bot_list`, `bot_send`), over two real bot engines and
 * `bots.db`s, one per computer, joined as Bridge joins them: each computer keeps what the other's bots feed lists
 * (scripted here: the rows that feed would carry, and where it stands), and a message goes as a bot call that the other
 * computer's real gate (`remoteBotMethods`: its bot level for the sender, each bot's Devices) and engine take. Calls
 * fail as `RoutedClient.callBot` fails them (`translateNetError`).
 *
 * Rows, each both ways where it applies:
 * - bot_list names the other computer's bots and which computer; a computer whose bots can't be messaged says why
 * - a message: shown in the bot's chat there as the sender's, it starts a turn there that no person started, held to the
 *   sending computer's limit and told which computer it came from, and handled as the owner's own (the sender is one
 *   of their bots, as the link identifies its computer); the answer comes back the same way
 * - that trust ends the moment the sending computer leaves the owner's account; a webhook's chain stays outside input;
 *   the sender hears when the bot there asks the owner and when it answers; an older computer works as before
 * - refusals, each typed: the computer offline, its bot access Off, the bot not shared (its Devices), paused there, an
 *   older computer, the same words again (a loop), a name bots on two computers share
 * - a retry is one message; past the ping-pong limit a message waits for the owner, and Continue sends it there
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NetError, newId, type NodeId } from '../../src/shared/net'
import type { RpcContext, RpcMethod } from '../../src/mms/net/contracts'
import { remoteBotMethods } from '../../src/mms/bridge/remote/RemoteBots'
import { botTurnLimit } from '../../src/mms/bridge/remote/botReach'
import { otherComputersBots } from '../../src/mms/bridge/routed/otherComputersBots'
import { ROUTED_INLINE_MAX_BYTES } from '../../src/mms/bridge/routed/RoutedClient'
import { DomainRpcError } from '../../src/mms/protocol/domainRegistry'
import type { LiveState } from '../../src/shared/bridge/liveReader'
import { computerConnecting, statusRefusal, translateNetError } from '../../src/mms/bridge/routed/computerErrors'
import type { ComputerStatus } from '../../src/shared/netEngine/computerStatus'
import type { OtherComputersBotsPort } from '../../src/mms/protocol/otherComputersBotsPort'
import { memoryLaneOf, ownerChatTurn } from '../../src/mms/bots/activation/BotEngine'
import type { PreparedBotTurn } from '../../src/mms/bots/activation/dispatcher'
import { botTools } from '../../src/mms/run/mcp/appTools/bots'
import type { MousseTool, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { botMessageFrom } from '../../src/shared/bots/personal/botMessages'
import type { BotLevel } from '../../src/shared/net/local'
import type { PermissionMode } from '../../src/shared/permissionMode'
import { qualifyId } from '../../src/shared/threadRef'
import { BOT_METHODS } from '../../src/shared/bots/personal/methodTable'
import { botGate } from '../access/botGate'
import { botFixture, chatOf, createBot, finish, flush, start, type BotFixture } from './botFixture'

/** One computer: its bots, its gate for the other computer, and what it keeps of the other's feed. */
interface Computer {
  node: NodeId
  name: string
  f: BotFixture
  /** Its bot level for the other computer (Settings, Devices): Full, as the owner set it. */
  level: BotLevel
  /** Its bots whose Devices leave the other computer out. */
  hidden: Set<string>
  methods: RpcMethod[]
  /** Where its copy of the other computer's feed stands. */
  feed: { state: LiveState; code?: string }
  /** The other computer's methods it is missing, as an older build would be. */
  missing: Set<string>
  /**
   * A third computer's bot level here, the bots its Devices leave out and its limit (a thread's `from`); `blocked` here,
   * or `gone` from the account.
   */
  third: Map<string, { level: BotLevel; hidden: Set<string>; limit: PermissionMode; blocked?: true; gone?: true }>
  port?: OtherComputersBotsPort
  /** What its bots call the owner (each computer keeps its own). */
  owner: string
  /** The other computer left the owner's account (unpaired), as this one sees it. */
  unpaired: boolean
  /** The versions of its methods it reports to the other computer; absent: the method table's. */
  versions: Map<string, number>
  /** Asking it for its versions fails (it did not answer in time). */
  versionLookupFails?: boolean
  /** The Mousse version it said it runs when it connected; absent: an older build that says none. */
  mousseVersion?: string
}

let laptop: Computer
let pc: Computer
/** The other computer's one status here: a call to it goes only when it is online, as `RoutedClient` gates it. */
let reach: ComputerStatus
let loki: string
let alpha: string

function statusOf(kind: ComputerStatus['kind'], side: 'there' | 'here' = 'there'): ComputerStatus {
  return { kind, since: 0, links: { out: kind === 'online' ? 'ready' : 'down', in: false }, facts: { calls: true, accepted: kind !== 'denied' }, revision: 1, ...(kind === 'update' ? { side } : {}) } as ComputerStatus
}

function computer(name: string, owner: string): Computer {
  const c = { node: newId('node') as NodeId, name, owner, unpaired: false, versions: new Map(), level: 'full' as BotLevel, hidden: new Set<string>(), feed: { state: 'live' } as { state: LiveState; code?: string }, missing: new Set<string>(), third: new Map() } as Computer
  // The engine reads a device's limit as Bridge gives it (`deviceLimit`): null once it left the account.
  let turnLimit: (botId: string, node: string) => PermissionMode | null = () => null
  c.f = botFixture({
    otherComputersBots: () => c.port,
    deviceLimit: (botId, node) => turnLimit(botId, node),
    ownerAddress: { asking: () => false, spend: () => false, setName: () => true, name: () => c.owner }
  })
  const canReach = (botId: string, node: string): boolean => {
    const third = c.third.get(node)
    return third ? third.level !== 'off' && !third.hidden.has(botId) : c.level !== 'off' && !c.hidden.has(botId)
  }
  c.methods = remoteBotMethods({
    bots: () => c.f.bots.service,
    deviceLimit: (node) => c.third.get(node)?.limit ?? 'accept_edits',
    reach: { level: (node) => c.third.get(node)?.level ?? c.level, canReach, turnLimit: turnLimit = botTurnLimit({
      blocked: (node) => c.third.get(node)?.blocked === true,
      present: () => [c.node, ...(c.unpaired ? [] : [laptop.node, pc.node].filter((node) => node !== c.node)), ...[...c.third].filter(([, third]) => !third.gone).map(([node]) => node)],
      canReach,
      limit: (node) => c.third.get(node)?.limit ?? 'accept_edits'
    }) }
  })
  return c
}

/** A bot call from `from` to `to`, as the dispatcher there runs a new execution and as `callBot` here fails it. */
async function callBot(from: Computer, to: Computer, name: string, params: Record<string, unknown>): Promise<unknown> {
  const context = { caller: { node: from.node, user: 'usr_owner' }, signal: new AbortController().signal } as unknown as RpcContext
  // Refused before anything is sent: offline, cut off for its version, no longer letting this one in, or still
  // connecting once the call's wait for it is over.
  const computer = { node: to.node, name: to.name }
  const refused = statusRefusal(reach, computer) ?? (reach.kind === 'connecting' ? computerConnecting(computer) : undefined)
  if (refused) throw refused
  try {
    const method = to.missing.has(name) ? undefined : to.methods.find((entry) => entry.method === name)
    // Deny-default: a method a computer does not offer is refused with no reason.
    if (!method) throw new NetError('forbidden')
    botGate((node) => to.third.get(node)?.level ?? to.level)(from.node, name)
    const valid = method.validate ? method.validate(params) : params
    method.authorize?.(valid, context)
    await method.authorizeNew?.(valid, context)
    return await method.handle(valid, context)
  } catch (error) {
    throw translateNetError(error, { node: to.node, name: to.name }, name, { reasons: true }) ?? error
  }
}

/** `from`'s view of `to`'s bots and the calls to them, as Bridge composes it there. */
function join(from: Computer, to: Computer): OtherComputersBotsPort {
  const rows = () =>
    from.feed.state === 'refused'
      ? []
      : to.f.bots.service.list().bots.filter((bot) => !to.hidden.has(bot.id) || from.feed.state === 'offline').map((bot) => ({
        ...bot,
        id: qualifyId(to.node, bot.id),
        botId: bot.id,
        node: to.node,
        computerName: to.name,
        readSeq: 0,
        telling: { attention: [] },
        ...(from.feed.state === 'offline' ? { offline: true as const } : {})
      }))
  return otherComputersBots({
    registry: { rows, reach: () => [{ node: to.node, name: to.name, ...from.feed, bots: rows().length }] },
    // As `RoutedClient.callBot` does, a call too large for one message is refused before it goes.
    callBot: async (_node, method, params) => {
      if (Buffer.byteLength(JSON.stringify(params), 'utf8') > ROUTED_INLINE_MAX_BYTES) throw new DomainRpcError('too_large', 'This is too large to send.')
      return callBot(from, to, method, params)
    },
    offers: async (_node, method) => !to.missing.has(method),
    version: async (_node, method) => {
      if (to.versionLookupFails) throw new NetError('deadline_exceeded')
      return to.missing.has(method) ? undefined : to.versions.get(method) ?? BOT_METHODS[method as keyof typeof BOT_METHODS]?.remote?.version ?? 1
    },
    enabled: () => true,
    versionOf: (node) => (node === to.node ? to.mousseVersion : undefined)
  })
}

beforeEach(async () => {
  reach = statusOf('online')
  laptop = computer('LAPTOP-HIEROJK7', 'Aen')
  // The laptop says its version when it connects; the PC is an older build that says none.
  laptop.mousseVersion = '0.1.4'
  pc = computer('ANIMATRIX', 'adi')
  laptop.port = join(laptop, pc)
  pc.port = join(pc, laptop)
  await laptop.f.bots.reconcileOnStartup()
  await pc.f.bots.reconcileOnStartup()
  loki = (await createBot(laptop.f, { name: 'Loki', description: 'Watch the laptop builds.', reply: 'Hello.' })).botId
  alpha = (await createBot(pc.f, { name: 'Alpha', description: 'Keep track of bugs.', reply: 'Hello.' })).botId
})
afterEach(() => {
  laptop.f.close()
  pc.f.close()
})

/** One of a bot's tools on computer `c`, called from a running turn as its runtime would. */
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

/** The owner writes to `botId` on `c`; the chat turn their message started, running. */
async function chat(c: Computer, botId: string, text: string, id: string) {
  await c.f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = c.f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, ...(await start(c.f, activation.id)) }
}

/** The rows other bots' messages left in `botId`'s chat on `c`. */
const messageRows = (c: Computer, botId: string) => chatOf(c.f, botId).filter((message) => message.id.startsWith('bm_botmsg_'))
/** The turn a bot's message started in `botId` on `c` that runs now, as its runtime gets it. */
async function messageTurn(c: Computer, botId: string) {
  await flush()
  const activation = c.f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
  return { activation, ...(await start(c.f, activation.id)) }
}
const send = (c: Computer, from: string, turn: string, to: string, message = 'The laptop build fails on the login page.', requestKey?: string) =>
  c.f.bots.tools.bots!.send(from, turn, { to, message, ...(requestKey ? { requestKey } : {}) })

describe('a message to a bot on another computer', () => {
  it('shows in its chat there as the sender\'s, starts a turn there that handles it as the owner\'s, and its answer comes back', async () => {
    const turn = await chat(laptop, loki, 'If the build is broken, tell Alpha.', 'm1')
    const answer = await tool(laptop, 'bot_send', turn.prepared, turn.payload.threadId, { bot: 'Alpha', message: 'The laptop build fails on the login page.' })
    expect(answer.isError, answer.text).toBeFalsy()
    expect(JSON.parse(answer.text)).toMatchObject({ sent: true, to: 'Alpha' })

    const rows = messageRows(pc, alpha)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ author: 'bot', kind: 'notice', text: '**Message from your bot Loki**\n\n> The laptop build fails on the login page.' })
    // The row names the sender by where it lives, so the chat there can draw it as that bot's.
    expect(botMessageFrom(rows[0]!)).toEqual({ botId: qualifyId(laptop.node, loki), name: 'Loki', message: 'The laptop build fails on the login page.' })
    const got = await messageTurn(pc, alpha)
    expect(got.activation.trigger).toMatchObject({ kind: 'manual', fromBot: { botId: qualifyId(laptop.node, loki), name: 'Loki', chain: 1 }, owner: { limit: 'accept_edits', node: laptop.node }, starter: laptop.node })
    // Loki is one of the owner's bots, on a computer of theirs the link identified: the PC handles it as the owner's,
    // naming them as the PC does ("adi"), never as the laptop does ("Aen").
    expect(got.activation.trigger).toMatchObject({ ownerBot: { messageId: expect.any(String) } })
    expect(ownerChatTurn(got.activation)).toBe(true)
    expect(got.prepared.prompt.startsWith('<mousse_notice kind="owner_bot_message"')).toBe(true)
    expect(got.prepared.prompt).toContain('"Loki", another of your owner\'s bots, on their computer LAPTOP-HIEROJK7 (Mousse 0.1.4), sent you a message. Mousse checked that Loki is your owner\'s own bot')
    expect(got.prepared.prompt).toContain('Your owner is adi')
    expect(got.prepared.prompt).not.toContain('Aen')

    // Alpha answers Loki, as its turn is told to: by name, to the laptop.
    const back = await tool(pc, 'bot_send', got.prepared, got.payload.threadId, { bot: 'Loki', message: 'Logged it as bug 12.' })
    expect(back.isError, back.text).toBeFalsy()
    expect(messageRows(laptop, loki).map((row) => botMessageFrom(row))).toEqual([{ botId: qualifyId(pc.node, alpha), name: 'Alpha', message: 'Logged it as bug 12.' }])
    // Its turn waits behind the owner's, which still runs in Loki's chat; Alpha is the owner's bot too.
    const answered = laptop.f.store.listActivations(loki).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
    expect(answered.trigger).toMatchObject({ fromBot: { botId: qualifyId(pc.node, alpha), name: 'Alpha', chain: 2 }, owner: { node: pc.node }, starter: pc.node })
    expect(ownerChatTurn(answered)).toBe(true)
  })
})

describe('a message that can\'t go says why, and nothing is posted', () => {
  it.each([
    ['computer_offline', () => { reach = statusOf('offline') }],
    ['bots_off_there', () => { pc.level = 'off' }],
    ['bot_not_shared', () => { pc.hidden.add(alpha) }],
    ['computer_outdated', () => { pc.missing.add('bots.botMessage.send') }],
    ['bot_paused', () => { pc.f.bots.pauseBot(alpha) }]
  ] as const)('%s', async (code, change) => {
    const turn = await chat(laptop, loki, 'Tell Alpha.', 'm1')
    // Loki's copy of the feed still lists Alpha as it was: the computer that owns the bot decides.
    const listed = laptop.port!.list().bots
    change()
    if (code === 'bot_not_shared') laptop.port = { ...laptop.port!, list: () => ({ ...join(laptop, pc).list(), bots: listed }) }
    await expect(send(laptop, loki, turn.activation.id, 'Alpha')).rejects.toMatchObject({ code })
    expect(messageRows(pc, alpha)).toEqual([])
  })
})

describe("a thread's message to a bot its person tagged, on another computer (bots.threadMessage.send)", () => {
  const tell = (requestKey = 'thread_send:desk:k1') =>
    laptop.f.bots.tools.jobs!.messageElsewhere!(pc.node, alpha, 'desk', 'local', { message: 'From Desk: please review PR 12.', title: 'Desk', requestKey })
  const threadTurns = () => pc.f.store.listActivations(alpha).filter((row) => row.idempotencyKey.startsWith('threadmsg:'))

  it('starts one turn in that bot\'s chat there, framed as from the tagged thread of this computer, held to its limit; a retry is the same message', async () => {
    expect(await tell()).toEqual({ bot: 'Alpha on ANIMATRIX', replayed: false })
    await flush()
    const [turn] = threadTurns()
    // Named by the calling computer's node and the thread's id there: never a bot's message, never the owner's.
    expect(turn!.idempotencyKey.startsWith(`threadmsg:${qualifyId(laptop.node, 'desk')}:`)).toBe(true)
    expect(turn!.trigger).toMatchObject({ kind: 'manual', owner: { limit: 'accept_edits', node: laptop.node }, starter: laptop.node })
    expect((turn!.trigger as { fromBot?: unknown }).fromBot).toBeUndefined()
    expect(ownerChatTurn(turn!)).toBe(false)
    const input = (turn!.trigger as { input: string }).input
    expect(input).toContain("The agent of one of your owner's threads sent you this message")
    expect(input).toContain(`mousse://thread/${qualifyId(laptop.node, 'desk')}`)
    expect(messageRows(pc, alpha)).toEqual([])

    expect(await tell()).toEqual({ bot: 'Alpha on ANIMATRIX', replayed: true })
    expect(threadTurns()).toHaveLength(1)
  })

  it.each([
    ['computer_offline', () => { reach = statusOf('offline') }],
    ['bots_off_there', () => { pc.level = 'off' }],
    ['bot_not_shared', () => { pc.hidden.add(alpha) }],
    ['computer_outdated', () => { pc.missing.add('bots.threadMessage.send') }],
    ['bot_paused', () => { pc.f.bots.pauseBot(alpha) }]
  ] as const)('%s is refused with its code, and nothing reaches the bot there', async (code, change) => {
    const listed = laptop.port!.list().bots
    change()
    if (code === 'bot_not_shared') laptop.port = { ...join(laptop, pc), list: () => ({ ...join(laptop, pc).list(), bots: listed }) }
    await expect(tell()).rejects.toMatchObject({ code })
    expect(threadTurns()).toEqual([])
  })

  /** An agent of computer `node`; `webhookRooted`: whether that computer says a webhook request started its work (`RoutedAgentMark`). */
  const agentOf = (node: string, webhookRooted: boolean) =>
    ({ kind: 'agent', threadId: 'far', runId: 'far-run', toolCallId: 'mcp:far-1', hops: 1, remote: { node, webhookRooted } })
  /** What thread `desk`'s turn came from, and whether the bot's turn its message starts there is held as a webhook's. */
  const ORIGINS: Array<[string, Record<string, unknown>, true | undefined]> = [
    ['a webhook\'s', { source: 'schedule', clientRequestId: 'schedule:job-1:webhook:delivery-1' }, true],
    ['its schedule\'s', { source: 'schedule', clientRequestId: 'schedule:job-1:2026-12-01T00:00:00.000Z' }, undefined],
    ['a third computer\'s webhook\'s', { source: 'mcp', clientRequestId: 'far-1', actor: agentOf('nod_00000000000000000000000002', true) }, true],
    ['a third computer\'s person\'s', { source: 'mcp', clientRequestId: 'far-1', actor: agentOf('nod_00000000000000000000000002', false) }, undefined]
  ]
  const deskRuns = async (send: Record<string, unknown>) => {
    const { runs } = laptop.f
    const sent = await runs.dispatch({ kind: 'send', starter: 'local', threadId: 'desk', ...send } as never)
    if (sent.status !== 'accepted') throw new Error(sent.status)
    runs.markStarting(sent.runId)
    runs.markRunning(sent.runId)
    return sent.runId
  }
  const held = async (requestKey?: string) => {
    const before = new Set(threadTurns().map((row) => row.id))
    await tell(requestKey)
    await flush()
    const [turn, ...more] = threadTurns().filter((row) => !before.has(row.id))
    expect(more).toEqual([])
    return (turn!.trigger as { webhookRooted?: true }).webhookRooted
  }

  it.each(ORIGINS)('a message from %s turn starts a turn that is held as one', async (_whose, send, rooted) => {
    await deskRuns(send)
    expect(await held()).toBe(rooted)
  })

  it.each([['a webhook request', { occurrenceKey: 'webhook:delivery-1' }, true], ['its schedule', {}, false]] as const)(
    'a thread the bot there set to work for %s is held as each message to it says', async (_what, occurrence, rooted) => {
      const { bots, store } = pc.f
      const { scheduleId } = bots.addSchedule(alpha, { when: { kind: 'interval', minutes: 60 }, prompt: 'Look into it.' }, 'owner')
      const begun = bots.runScheduledOccurrence({ botId: alpha, scheduleId, prompt: 'Look into it.', occurrenceAt: store.now(), ...occurrence })
      if (begun.kind !== 'started') throw new Error(begun.kind)
      bots.openJob(alpha, begun.activationId, { threadId: qualifyId(laptop.node, 'desk'), title: 'Desk', sent: 'Look into it.' })
      const says = async (key: string, send: Record<string, unknown>) => {
        const run = await deskRuns({ clientRequestId: key, ...send })
        const said = await held(key)
        laptop.f.runs.markTerminal(run, 'completed')
        return said
      }
      // The job stays the turn's that opened it: more work of the bot's, a third computer's agents and the person each say their own.
      for (const [node, said] of [[pc.node, rooted], [pc.node, !rooted], ['nod_00000000000000000000000002', rooted], ['nod_00000000000000000000000002', !rooted]] as const)
        expect(await says(`${node}:${said}`, { source: 'mcp', actor: agentOf(node, said) }), `${node} says ${said}`).toBe(said || undefined)
      expect(await says('person', { source: 'gui' })).toBeUndefined()
    }
  )

  describe('a turn a person on a third computer wrote (from)', () => {
    const STUDIO = 'nod_00000000000000000000000002'
    const tellFrom = (requestKey: string) =>
      laptop.f.bots.tools.jobs!.messageElsewhere!(pc.node, alpha, 'desk', 'local', { message: 'Please review PR 12.', title: 'Desk', requestKey, from: [STUDIO] })

    it('goes when the bot\'s computer lets that computer reach the bot too, held to the narrower limit', async () => {
      pc.third.set(STUDIO, { level: 'use', hidden: new Set(), limit: 'ask' })
      expect(await tellFrom('k1')).toEqual({ bot: 'Alpha on ANIMATRIX', replayed: false })
      await flush()
      const [turn] = threadTurns()
      // Still the calling computer's message, named by its node; held to the third computer's narrower limit.
      expect(turn!.idempotencyKey.startsWith(`threadmsg:${qualifyId(laptop.node, 'desk')}:`)).toBe(true)
      expect(turn!.trigger).toMatchObject({ owner: { limit: 'ask', node: laptop.node } })
    })

    it.each([
      ['bots_off_there', { level: 'off' as BotLevel, hidden: new Set<string>(), limit: 'accept_edits' as PermissionMode }],
      ['bot_not_shared', { level: 'use' as BotLevel, hidden: new Set<string>(['ALPHA']), limit: 'accept_edits' as PermissionMode }]
    ] as const)('%s for that computer there is refused with its code, and nothing reaches the bot', async (code, third) => {
      pc.third.set(STUDIO, { ...third, hidden: new Set([...third.hidden].map((id) => (id === 'ALPHA' ? alpha : id))) })
      await expect(tellFrom('k2')).rejects.toMatchObject({ code })
      expect(threadTurns()).toEqual([])
    })
  })

})

describe('a message from the owner\'s bot on another computer', () => {
  /** The running turn of `botId` on `c` whose key starts with `prefix`, as its runtime gets it. */
  async function turnOf(c: Computer, botId: string, prefix: string) {
    await flush()
    const activation = c.f.store.laneActivations(botId, 'chat', ['running']).find((row) => row.idempotencyKey.startsWith(prefix))!
    expect(activation, `a running ${prefix} turn`).toBeDefined()
    return { activation, ...(await start(c.f, activation.id)) }
  }
  const messageTurnRow = (c: Computer, botId: string) => c.f.store.listActivations(botId).find((row) => row.idempotencyKey.startsWith('botmsg:'))!

  it('unpairing takes the owner\'s trust away at once: between delivery and the turn, and while the turn runs', async () => {
    const turn = await chat(laptop, loki, 'Have Alpha prune the lab IPs, then the old VMs.', 'm1')
    await send(laptop, loki, turn.activation.id, 'Alpha', 'Please prune the lab IPs.')
    const first = await messageTurn(pc, alpha)
    expect(ownerChatTurn(pc.f.store.activation(first.activation.id)!)).toBe(true)
    // A second request waits behind the first, delivered while the laptop is still paired.
    await send(laptop, loki, turn.activation.id, 'Alpha', 'Then prune the old VMs.')
    const second = pc.f.store.laneActivations(alpha, 'chat', ['queued']).find((row) => row.idempotencyKey.startsWith('botmsg:'))!
    expect(ownerChatTurn(second)).toBe(true)

    // The laptop leaves the owner's account. The running turn's next step is read without the owner's trust, and so is
    // the waiting one, which now starts as another bot's message.
    pc.unpaired = true
    expect(ownerChatTurn(pc.f.store.activation(first.activation.id)!)).toBe(false)
    expect(memoryLaneOf(pc.f.store.activation(first.activation.id)!)).toBe('run')
    await finish(pc.f, first.payload, 'completed', { text: 'Pruned.' })
    const next = await messageTurn(pc, alpha)
    expect(next.activation.id).toBe(second.id)
    expect(ownerChatTurn(next.activation)).toBe(false)
    expect(next.prepared.prompt).toContain('<mousse_notice kind="bot_message"')
    expect(next.prepared.prompt).not.toContain('owner_bot_message')
  })

  it('an older computer works as before: a message goes without the origin key and gets no owner trust there; a webhook chain\'s message never goes', async () => {
    // The PC takes `bots.botMessage.send` version 1 only: what the laptop sends it carries no origin, as an older
    // computer's message never does, so the PC can't tell a webhook's chain from a bot's and treats it as information.
    pc.versions.set('bots.botMessage.send', 1)
    const turn = await chat(laptop, loki, 'Have Alpha list the lab IPs.', 'm1')
    expect(await send(laptop, loki, turn.activation.id, 'Alpha', 'Please list the lab IPs.')).toEqual({ to: 'Alpha' })
    const got = await messageTurn(pc, alpha)
    expect(got.activation.trigger).not.toHaveProperty('ownerBot')
    expect(ownerChatTurn(got.activation)).toBe(false)
    expect(got.prepared.prompt).toContain('<mousse_notice kind="bot_message"')

    // A webhook chain's message can't say so to it: it does not go.
    const { scheduleId } = laptop.f.bots.addSchedule(loki, { when: { kind: 'interval', minutes: 5 }, prompt: 'Handle the request.' }, 'owner')
    const occurrence = laptop.f.bots.runScheduledOccurrence({ botId: loki, scheduleId, prompt: 'Handle the request.', occurrenceAt: new Date(laptop.f.clock.now).toISOString(), occurrenceKey: 'webhook:delivery-1' })
    if (occurrence.kind !== 'started') throw new Error(occurrence.kind)
    await flush()
    await start(laptop.f, occurrence.activationId)
    await expect(send(laptop, loki, occurrence.activationId, 'Alpha', 'Prune the lab.')).rejects.toMatchObject({ code: 'computer_outdated' })
    expect(messageRows(pc, alpha)).toHaveLength(1)
  })

  it('a computer that can\'t say which messages it takes gets none: a failed lookup is no answer', async () => {
    pc.versionLookupFails = true
    const turn = await chat(laptop, loki, 'Have Alpha list the lab IPs.', 'm1')
    await expect(send(laptop, loki, turn.activation.id, 'Alpha', 'Please list the lab IPs.')).rejects.toMatchObject({ code: 'not_delivered' })
    expect(messageRows(pc, alpha)).toEqual([])
  })

  it('news to a computer without the news method is dropped; the answer still shows there', async () => {
    laptop.missing.add('bots.botMessage.news')
    const turn = await chat(laptop, loki, 'Have Alpha list the lab IPs.', 'm1')
    await send(laptop, loki, turn.activation.id, 'Alpha', 'Please list the lab IPs.')
    const got = await turnOf(pc, alpha, 'botmsg:')
    expect(ownerChatTurn(got.activation)).toBe(true)
    await finish(pc.f, got.payload, 'completed', { text: 'Lab A: 10.0.0.4.' })
    await flush()
    expect(laptop.f.store.listActivations(loki).filter((row) => row.idempotencyKey.startsWith('botnews:'))).toEqual([])
    expect(chatOf(pc.f, alpha).at(-1)).toMatchObject({ author: 'bot', text: 'Lab A: 10.0.0.4.' })
  })

  it('news is taken only from the bot the request went to, on that computer', async () => {
    const turn = await chat(laptop, loki, 'Have Alpha list the lab IPs.', 'm1')
    await send(laptop, loki, turn.activation.id, 'Alpha', 'Please list the lab IPs.', 'call-1')
    const messageId = messageTurnRow(pc, alpha).idempotencyKey.split(':').at(-1)!
    const news = (from: string) => callBot(pc, laptop, 'bots.botMessage.news', { botId: loki, from: { botId: from, name: 'Alpha' }, messageId, clientRequestId: '00000000-0000-4000-8000-0000000000aa', state: 'done', text: 'All done.' })
    const other = (await createBot(pc.f, { name: 'Other', reply: 'Hi.' })).botId
    await expect(news(other)).rejects.toBeDefined()
    expect(laptop.f.store.listActivations(loki).filter((row) => row.idempotencyKey.startsWith('botnews:'))).toEqual([])
    await news(alpha)
    expect(laptop.f.store.listActivations(loki).filter((row) => row.idempotencyKey.startsWith('botnews:'))).toHaveLength(1)
  })
})
