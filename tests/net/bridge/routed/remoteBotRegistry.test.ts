/**
 * The bots of other computers on the viewing computer (`RemoteBotRegistry`, `RemoteBotChats`), over the real copy on
 * disk (`SqliteRemoteBots`) and a scripted Bridge, so each feed snapshot, each chat record and each way a stream ends
 * is under the test's control. What the disk holds is read through a second store on the same file, as a restart
 * would read it. The same flows over two real daemons are `tests/netEngine/checks/remoteBotCopies.test.ts`.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteBotRegistry, nextFeed, nextGrant, shownGrant, type FeedEvent, type FeedState, type GrantEvent, type GrantState } from '../../../../src/mms/bridge/routed/RemoteBotRegistry'
import { botChatSubject } from '../../../../src/mms/bridge/routed/RemoteBotChats'
import { REMOTE_BOT_COPY_LIMITS, SqliteRemoteBots, type RemoteBotCopyLimits } from '../../../../src/mms/bridge/routed/remoteBotStore'
import { PRIVATE_BOTS_SUBJECT } from '../../../../src/mms/bridge/remote/privateStreams'
import { BotMarksStore } from '../../../../src/mms/bots/marks/BotMarksStore'
import { RemoteBotFiles } from '../../../../src/mms/bridge/routed/remoteBotFiles'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { engineLimits } from '../../../../src/mms/netEngine/limits'
import type { ComputerStatus } from '../../../../src/shared/netEngine/computerStatus'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

const KEEPER = 'bot-keeper'
const WRITER = 'bot-writer'
const row = (id: string, name = id) => ({ id, name, stateText: 'Idle', readSeq: 0, telling: { attention: [] } })
const feedOf = (...ids: string[]) => ({ kind: 'mousse.bots', version: 1, bots: ids.map((id) => row(id)) })
const message = (seq: number, text = `message ${seq}`) => ({ id: `bm_${seq}`, seq, at: new Date(1_700_000_000_000 + seq).toISOString(), author: 'bot', kind: 'reply', text, chips: [] })
const chatOf = (botId: string, messages: unknown[]) => ({ kind: 'mousse.bot', version: 1, bot: row(botId), page: { messages } })

interface Attached {
  update(value: { kind: 'snapshot'; value: unknown } | { kind: 'event'; type: string; data: unknown }): void
  error(code: string): void
  delta?(type: string, data: unknown): void
  close: ReturnType<typeof vi.fn>
}

function harness(options: { limits?: Partial<RemoteBotCopyLimits> } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-bots-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const path = join(dir, 'bots', 'other-computers.db')
  const node = newId('node') as NodeId
  const roster: { list: Array<{ node: NodeId; name: string }> | undefined; unsure?: (node: NodeId) => boolean } = { list: [{ node, name: 'Mac mini' }] }
  const online = new Set<NodeId>([node])
  const bridge = { on: true }
  /** The Bridge's attachments, by `<node> <subject>`. */
  const attached = new Map<string, Attached>()
  /**
   * What the bot's computer answers an open with (`refuse.feed`, `refuse.chat`), and what this computer's own Bridge
   * fails an attach with before asking it (`local`).
   */
  const refuse = { feed: undefined as NetError | undefined, chat: undefined as NetError | undefined, local: undefined as NetError | undefined }
  /** What the bot's computer answers `bridge.access.mine` with (`answer`), or fails it with (`error`). */
  const access = { answer: { v: 1, bots: 'full' } as unknown, error: undefined as NetError | undefined }
  const client = {
    rpc: vi.fn(async (method: string) => {
      if (method === 'bridge.access.mine') {
        if (access.error) throw access.error
        return access.answer
      }
      const no = method === 'bridge.bots.open' ? refuse.feed : refuse.chat
      if (no) throw new NetError(no.code, no.message, { details: no.details })
      return {}
    })
  }
  /**
   * The computer's one status, the gate of every call to it (`RoutedClient`); none, as for a v1 device, until a test sets
   * one (`status`). Calls go through the real `RoutedClient`, so what the registry reads is the kind a call fails with.
   */
  let status: ComputerStatus | undefined
  const waiting = new Set<() => void>()
  const lifetime = new AbortController()
  cleanups.push(() => lifetime.abort())
  const routed = new RoutedClient({
    session: () => ({ rpc: client.rpc, state: () => 'open' }) as never,
    status: () => status,
    changed: (_node, signal) =>
      new Promise<void>((resolve) => {
        const done = (): void => {
          waiting.delete(done)
          resolve()
        }
        waiting.add(done)
        signal.addEventListener('abort', done, { once: true })
      }),
    computer: (each) => ({ node: each, name: 'Mac mini' }),
    signal: lifetime.signal
  })
  let revision = 0
  const setStatus = (kind: ComputerStatus['kind'], more: Partial<ComputerStatus> = {}): void => {
    status = { kind, since: Date.now(), links: { out: kind === 'online' ? 'ready' : 'down', in: false }, facts: { calls: true, accepted: kind !== 'denied' }, revision: ++revision, ...more } as ComputerStatus
    for (const done of [...waiting]) done()
  }
  const hub = {
    attach: vi.fn(async (ref: { nodeId: NodeId; entityId: string }, update: Attached['update'], error: Attached['error'], options: { open(): Promise<unknown> }, delta?: Attached['delta']) => {
      if (refuse.local) throw refuse.local
      await options.open()
      const close = vi.fn()
      attached.set(`${ref.nodeId} ${ref.entityId}`, { update, error, delta, close })
      return { close, descriptor: {} as never }
    }),
    dropCopy: vi.fn(async (_ref: { nodeId: NodeId; entityId: string }, _options: unknown) => true)
  }
  const stores: SqliteRemoteBots[] = []
  /** What this computer marks on bots: a bot lost here takes its marks with it. */
  const marks = new BotMarksStore(join(dir, 'bots'))
  /** The copies of the files their chats show: a bot lost here takes them with it. */
  const files = new RemoteBotFiles({ folder: join(dir, 'bots', 'remote-files'), read: async () => { throw new Error('not read here') }, enabled: () => false })
  const open = (): RemoteBotRegistry => {
    const store = new SqliteRemoteBots(path, Date, options.limits)
    stores.push(store)
    const registry = new RemoteBotRegistry({
      hub: hub as never,
      client: routed,
      store,
      computers: () => roster.list && { computers: roster.list, ...(roster.unsure ? { unsure: roster.unsure } : {}) },
      online: (each) => online.has(each),
      enabled: () => bridge.on,
      // Long enough that a test sees what is written at once, not on the timer.
      saveSettleMs: 60_000,
      marks,
      files
    })
    cleanups.push(() => registry.close())
    return registry
  }
  /** What a restart would read from disk: a second store on the same file. */
  const disk = () => {
    const store = new SqliteRemoteBots(path)
    try {
      return { feeds: store.feeds().map((entry) => ({ node: entry.node, bots: JSON.parse(entry.snapshot).bots.map((bot: { id: string }) => bot.id) })), chats: store.chats() }
    } finally {
      store.close()
    }
  }
  const feed = () => attached.get(`${node} ${PRIVATE_BOTS_SUBJECT}`)!
  const chat = (botId: string) => attached.get(`${node} ${botChatSubject(botId)}`)!
  /** The computer goes away: what it last sent is written to disk. */
  const away = (registry: RemoteBotRegistry) => {
    online.delete(node)
    registry.nodeOffline(node)
  }
  /** It is reached again (its streams stay attached through the Bridge). */
  const back = async (registry: RemoteBotRegistry) => {
    online.add(node)
    await registry.reconcile()
  }
  /**
   * Connects, reads the feed with KEEPER and WRITER, opens KEEPER's chat with two messages, and leaves the computer
   * away, so the feed is on disk as a long session would have it by then.
   */
  const listed = async (registry: RemoteBotRegistry) => {
    await registry.reconcile()
    await vi.waitFor(() => expect(feed()).toBeDefined())
    feed().update({ kind: 'snapshot', value: feedOf(KEEPER, WRITER) })
    await registry.chats.open(node, KEEPER)
    chat(KEEPER).update({ kind: 'snapshot', value: chatOf(KEEPER, [message(1), message(2)]) })
    away(registry)
  }
  /** The Bridge's copies of streams dropped so far, by subject. */
  const droppedCopies = () => h.hub.dropCopy.mock.calls.map(([ref]) => ref.entityId)
  const h = { node, roster, online, bridge, hub, client, setStatus, refuse, access, open, disk, feed, chat, listed, away, back, path, droppedCopies, marks, files, dir, store: () => stores.at(-1)! }
  return h
}

const BOTS_OFF = new NetError('forbidden', 'Bots are off for this device.', { details: { reason: 'bots_off' } })
const GONE = new NetError('stream_unknown', 'This bot is gone.')

describe('the bots of another computer', () => {
  it('are listed under qualified ids, with the computer they live on', async () => {
    const h = harness()
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    expect(registry.rows()).toEqual([expect.objectContaining({ id: `${h.node}:${KEEPER}`, botId: KEEPER, node: h.node, computerName: 'Mac mini', name: KEEPER })])
    expect(registry.rows()[0]!.offline).toBeUndefined()
  })

  it('stay listed from the copy, marked offline, while their computer is away; the chat copy stays readable', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    expect(registry.rows().map((bot) => [bot.botId, bot.offline])).toEqual([[KEEPER, true], [WRITER, true]])
    expect(registry.chats.messages(h.node, KEEPER).map((each) => each.id)).toEqual(['bm_1', 'bm_2'])
    expect(h.disk()).toEqual({ feeds: [{ node: h.node, bots: [KEEPER, WRITER] }], chats: [expect.objectContaining({ node: h.node, bot: KEEPER, messages: 2 })] })
    // Nothing was dropped: offline is not a no.
    expect(h.hub.dropCopy).not.toHaveBeenCalled()
  })

  it('are listed after a restart from the copy on disk, offline, before their computer is reached, with their chat', async () => {
    const h = harness()
    await h.listed(h.open())
    const after = h.open()
    // Read on first use, without asking the computer.
    expect(after.rows().map((bot) => [bot.id, bot.offline])).toEqual([[`${h.node}:${KEEPER}`, true], [`${h.node}:${WRITER}`, true]])
    expect(after.chats.messages(h.node, KEEPER).map((each) => each.id)).toEqual(['bm_1', 'bm_2'])
    expect(h.hub.attach).toHaveBeenCalledTimes(2)
    // Its chat can't be opened while the computer is away; nothing is queued for it.
    await expect(after.chats.open(h.node, KEEPER)).rejects.toMatchObject({ code: 'peer_offline' })
  })
})

/**
 * Every way this computer loses bots of another computer (rule 10), and which it loses. Each drops the rows and the
 * chat copies at once, on disk too, and the Bridge's copy of their streams.
 */
const losses: Array<{ name: string; lost: string[]; lose(h: ReturnType<typeof harness>, registry: RemoteBotRegistry): Promise<void> | void }> = [
  {
    name: 'its bots feed is refused (its bot level for this one is Off)',
    lost: [KEEPER, WRITER],
    lose: (h, registry) => {
      // The feed is opened again (it ended while the session stayed up), and the computer refuses it now.
      h.feed().error('cancelled')
      h.refuse.feed = BOTS_OFF
      registry.nodeOnline(h.node)
    }
  },
  {
    name: 'its bots feed ends, and the computer refuses to open it again',
    lost: [KEEPER, WRITER],
    lose: (h) => {
      h.refuse.feed = BOTS_OFF
      h.feed().error('forbidden')
    }
  },
  { name: 'it leaves the user’s computers', lost: [KEEPER, WRITER], lose: async (h, registry) => { h.roster.list = []; await registry.reconcile() } },
  { name: 'its feed no longer lists the bot', lost: [KEEPER], lose: (h) => h.feed().update({ kind: 'snapshot', value: feedOf(WRITER) }) },
  ...[
    ['refuses to open the bot’s chat', BOTS_OFF],
    ['answers the bot’s chat is not there (the bot was deleted, or this one may not reach it)', GONE]
  ].map(([what, answer]) => ({
    name: `the bot’s computer ${what as string}`,
    lost: [KEEPER],
    lose: async (h: ReturnType<typeof harness>, registry: RemoteBotRegistry) => {
      h.chat(KEEPER).error('cancelled')
      h.refuse.chat = answer as NetError
      // Named as a call to another computer names it: a no there is `computer_forbidden`.
      await expect(registry.chats.open(h.node, KEEPER)).rejects.toMatchObject({ code: answer === BOTS_OFF ? 'computer_forbidden' : (answer as NetError).code })
    }
  }))
]

describe('losing bots of another computer', () => {
  for (const loss of losses)
    it(`drops ${loss.lost.length > 1 ? 'every bot' : 'the bot'}, row and chat copy, on disk too, when ${loss.name}`, async () => {
      const h = harness()
      const registry = h.open()
      await h.listed(registry)
      await h.back(registry)
      expect(h.disk().chats).toHaveLength(1)
      // Marks this computer keeps: on both bots, on a bot of a computer that can't be told gone now (so it is kept), and
      // on one of this computer's own.
      const other = newId('node') as NodeId
      h.roster.unsure = (node) => node === other
      const elsewhere = `${other}:other-bot`
      for (const ref of [`${h.node}:${KEEPER}`, `${h.node}:${WRITER}`, elsewhere, 'own-bot']) h.marks.set(ref, 'muted', true)
      // A picture each bot's chat showed here, kept as a file of this computer.
      const picture = join(h.dir, 'picture.png')
      writeFileSync(picture, 'png')
      for (const botId of [KEEPER, WRITER]) h.files.seed(h.node, botId, 'images/picture.png', 'picture.png', picture)
      const copies = new Map<string, string>()
      for (const botId of [KEEPER, WRITER]) copies.set(botId, (await h.files.fetch(h.node, botId, 'images/picture.png')).path)

      await loss.lose(h, registry)
      const kept = [KEEPER, WRITER].filter((id) => !loss.lost.includes(id))
      await vi.waitFor(() => expect(registry.rows().map((bot) => bot.botId)).toEqual(kept))
      // The lost bots' pictures go with them; a bot kept keeps its own.
      for (const [botId, copy] of copies) expect(existsSync(copy), botId).toBe(kept.includes(botId))
      // The lost bots' marks go with them, on disk too; every other bot keeps its own.
      expect(Object.keys(new BotMarksStore(join(h.path, '..')).list()).sort()).toEqual([...kept.map((id) => `${h.node}:${id}`), elsewhere, 'own-bot'].sort())
      expect(registry.chats.messages(h.node, KEEPER)).toEqual([])
      // On disk, at once: what a restart would read.
      const disk = h.disk()
      expect(disk.chats).toEqual([])
      expect(disk.feeds.flatMap((entry) => entry.bots)).toEqual(kept)
      expect(h.open().rows().map((bot) => bot.botId)).toEqual(kept)
      // The Bridge's copy of the lost chat's stream goes too, and of the feed's when the whole feed was refused.
      expect(h.hub.dropCopy).toHaveBeenCalledWith({ nodeId: h.node, entityId: botChatSubject(KEEPER) }, expect.anything())
      if (!kept.length) expect(h.hub.dropCopy).toHaveBeenCalledWith({ nodeId: h.node, entityId: PRIVATE_BOTS_SUBJECT }, expect.anything())
    })
})

describe('the copy of a bot’s chat', () => {
  it('takes the stream’s snapshot and its messages, and never a display-only note', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    await h.back(registry)
    const heard: Array<[string, unknown]> = []
    await registry.chats.open(h.node, KEEPER, { delta: (type, data) => heard.push([type, data]) })
    h.chat(KEEPER).update({ kind: 'event', type: 'bots.message', data: { botId: KEEPER, message: message(3) } })
    // A changed message takes the place of the one kept.
    h.chat(KEEPER).update({ kind: 'event', type: 'bots.message', data: { botId: KEEPER, message: message(2, 'edited') } })
    const before = h.disk()
    h.chat(KEEPER).delta!('bots.activity', { botId: KEEPER, activationId: 'act_1', chip: { kind: 'tool', label: 'Reading' } })
    h.chat(KEEPER).delta!('bots.reply', { botId: KEEPER, messageId: 'msg_1', role: 'assistant', text: 'The servers', added: false, timestamp: '2026-11-07T09:00:00.000Z' })
    // The window hears them; the copy does not change.
    expect(heard.map(([type]) => type)).toEqual(['bots.activity', 'bots.reply'])
    expect(heard[1]![1]).toMatchObject({ messageId: 'msg_1', timestamp: '2026-11-07T09:00:00.000Z' })
    expect(h.disk()).toEqual(before)
    expect(registry.chats.messages(h.node, KEEPER).map((each) => [each.id, each.text])).toEqual([['bm_1', 'message 1'], ['bm_2', 'edited'], ['bm_3', 'message 3']])
  })

  it('keeps the newest messages of a bot within its count and size, and leaves out a message too large', async () => {
    const limits = { chatMessages: 5, messageBytes: 2_000, chatBytes: 4 * 1_000 }
    const h = harness({ limits })
    const registry = h.open()
    await h.listed(registry)
    await h.back(registry)
    h.chat(KEEPER).update({ kind: 'snapshot', value: chatOf(KEEPER, Array.from({ length: 8 }, (_, at) => message(at + 1))) })
    expect(registry.chats.messages(h.node, KEEPER).map((each) => each.seq)).toEqual([4, 5, 6, 7, 8])
    h.chat(KEEPER).update({ kind: 'event', type: 'bots.message', data: { botId: KEEPER, message: message(9, 'x'.repeat(3_000)) } })
    expect(registry.chats.messages(h.node, KEEPER).map((each) => each.seq)).toEqual([4, 5, 6, 7, 8])
    // Four of about 1 100 bytes are more than the bot's 4 000: the oldest go until the rest fit.
    for (let seq = 10; seq <= 13; seq++)
      h.chat(KEEPER).update({ kind: 'event', type: 'bots.message', data: { botId: KEEPER, message: message(seq, 'y'.repeat(1_000)) } })
    expect(h.disk().chats[0]!.bytes).toBeLessThanOrEqual(limits.chatBytes)
    expect(registry.chats.messages(h.node, KEEPER).map((each) => each.seq)).toEqual([11, 12, 13])
  })

  it('keeps every chat together within the total: another chat goes, whole, with the Bridge’s copy of its stream; never one open', async () => {
    const limits = { totalChatBytes: 3_000 }
    const h = harness({ limits })
    const registry = h.open()
    await h.listed(registry)
    await h.back(registry)
    // About 1 100 bytes each.
    const big = (seq: number) => message(seq, 'z'.repeat(1_000))
    const writing = await registry.chats.open(h.node, WRITER)
    h.chat(WRITER).update({ kind: 'snapshot', value: chatOf(WRITER, [big(1), big(2)]) })
    expect(h.disk().chats.map((chat) => chat.bot).sort()).toEqual([KEEPER, WRITER])
    // While WRITER's chat is open it is not taken, though written before KEEPER's.
    h.chat(KEEPER).update({ kind: 'snapshot', value: chatOf(KEEPER, [big(1)]) })
    h.chat(KEEPER).update({ kind: 'event', type: 'bots.message', data: { botId: KEEPER, message: big(2) } })
    expect(h.disk().chats.map((chat) => chat.bot).sort()).toEqual([KEEPER, WRITER])
    expect(h.droppedCopies()).toEqual([])
    writing.close()
    h.chat(KEEPER).update({ kind: 'snapshot', value: chatOf(KEEPER, [big(3)]) })
    const chats = h.disk().chats
    expect(chats.map((chat) => chat.bot)).toEqual([KEEPER])
    expect(chats.reduce((sum, chat) => sum + chat.bytes, 0)).toBeLessThanOrEqual(limits.totalChatBytes)
    await vi.waitFor(() => expect(h.droppedCopies()).toEqual([botChatSubject(WRITER)]))
  })

  it('has named defaults for every cap', () => {
    // The plan's numbers: the newest ~200 messages per bot, within a total.
    expect(REMOTE_BOT_COPY_LIMITS.chatMessages).toBe(200)
    expect(REMOTE_BOT_COPY_LIMITS.totalChatBytes).toBeGreaterThanOrEqual(REMOTE_BOT_COPY_LIMITS.chatBytes)
  })
})

describe('a feed', () => {
  it('lists at most the rows kept for one computer', async () => {
    const h = harness({ limits: { feedRows: 3 } })
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf('bot-a', 'bot-b', 'bot-c', 'bot-d', 'bot-e') })
    expect(registry.rows().map((bot) => bot.botId)).toEqual(['bot-a', 'bot-b', 'bot-c'])
  })

  it('too large for its copy is not kept on disk, so a restart does not list bots that may be gone', async () => {
    const h = harness({ limits: { feedBytes: 300 } })
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    h.away(registry)
    expect(h.disk().feeds).toHaveLength(1)
    await h.back(registry)
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER, 'bot-a', 'bot-b', 'bot-c') })
    h.away(registry)
    expect(h.disk().feeds).toEqual([])
  })
})

/** Ways a stream fails that are this computer's own (its Bridge's checks of its copy), or an end it can't read a no from. */
const ownFailures: Array<{ name: string; fail(h: ReturnType<typeof harness>, registry: RemoteBotRegistry): Promise<void> | void; reset: (h: ReturnType<typeof harness>) => string }> = [
  {
    name: 'the feed ends with forbidden, and the computer opens it again',
    fail: (h) => h.feed().error('forbidden'),
    reset: () => PRIVATE_BOTS_SUBJECT
  },
  {
    name: 'the feed ends as a stream that is not there, and the computer opens it again',
    fail: (h) => h.feed().error('stream_unknown'),
    reset: () => PRIVATE_BOTS_SUBJECT
  },
  {
    name: 'the Bridge fails to open the feed with forbidden, before the computer is asked',
    fail: (h, registry) => {
      h.feed().error('cancelled')
      h.refuse.local = new NetError('forbidden')
      registry.nodeOnline(h.node)
    },
    reset: () => PRIVATE_BOTS_SUBJECT
  },
  { name: 'the chat ends with forbidden', fail: (h) => h.chat(KEEPER).error('forbidden'), reset: () => botChatSubject(KEEPER) },
  { name: 'the chat ends as a stream that is not there', fail: (h) => h.chat(KEEPER).error('stream_unknown'), reset: () => botChatSubject(KEEPER) },
  {
    name: 'the Bridge fails to open the chat as a stream that is not there, before the computer is asked',
    fail: async (h, registry) => {
      h.chat(KEEPER).error('cancelled')
      h.refuse.local = new NetError('stream_unknown')
      await expect(registry.chats.open(h.node, KEEPER)).rejects.toMatchObject({ code: 'stream_unknown' })
      h.refuse.local = undefined
    },
    reset: () => ''
  }
]

describe('a failure of this computer’s own', () => {
  for (const failure of ownFailures)
    it(`keeps the bots and their chat copies when ${failure.name}`, async () => {
      const h = harness()
      const registry = h.open()
      await h.listed(registry)
      await h.back(registry)
      const before = h.disk()
      await failure.fail(h, registry)
      const reset = failure.reset(h)
      // The Bridge's copy of the stream is read fresh; nothing of the bots goes.
      if (reset) await vi.waitFor(() => expect(h.droppedCopies()).toEqual([reset]))
      else await new Promise((resolve) => setTimeout(resolve, 20))
      expect(registry.rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
      expect(registry.chats.messages(h.node, KEEPER).map((each) => each.id)).toEqual(['bm_1', 'bm_2'])
      expect(h.disk()).toEqual(before)
      if (!reset) expect(h.droppedCopies()).toEqual([])
    })
})

describe('a drop that does not go through', () => {
  it('is tried again on the next pass, and what it holds is never listed meanwhile', async () => {
    const h = harness()
    const registry = h.open()
    const store = h.store()
    // The copy can't be read for now, so it is not read before the drop.
    const feeds = vi.spyOn(store, 'feeds').mockImplementation(() => {
      throw new Error('busy')
    })
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER, WRITER) })
    h.away(registry)
    expect(h.disk().feeds).toEqual([{ node: h.node, bots: [KEEPER, WRITER] }])
    // It leaves the user's computers while the disk is full and the Bridge busy.
    const dropComputer = vi.spyOn(store, 'dropComputer').mockImplementation(() => {
      throw new Error('disk full')
    })
    h.hub.dropCopy.mockRejectedValueOnce(new NetError('cancelled'))
    h.roster.list = []
    await registry.reconcile()
    expect(h.disk().feeds).toHaveLength(1)
    expect(registry.pendingDropNodes()).toEqual([h.node])
    // The copy can be read again: what the drop holds is not listed from it.
    feeds.mockRestore()
    dropComputer.mockRestore()
    expect(registry.rows()).toEqual([])
    // The next pass drops it, on disk and in the Bridge.
    await registry.reconcile()
    expect(h.disk()).toEqual({ feeds: [], chats: [] })
    // The Bridge's part goes on a later pass, once the one that failed has ended.
    await vi.waitFor(async () => {
      await registry.reconcile()
      expect(registry.pendingDropNodes()).toEqual([])
    })
    expect(h.droppedCopies().filter((subject) => subject === PRIVATE_BOTS_SUBJECT).length).toBeGreaterThanOrEqual(2)
  })
})

describe('what does not forget another computer’s bots', () => {
  it('Bridge off: nothing is attached, the rows stay listed offline, and the copies stay', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    await h.back(registry)
    const attaches = h.hub.attach.mock.calls.length
    const before = h.disk()
    h.bridge.on = false
    await registry.reconcile()
    await registry.reconcile()
    expect(registry.rows().map((bot) => [bot.botId, bot.offline])).toEqual([[KEEPER, true], [WRITER, true]])
    expect(h.disk()).toEqual(before)
    expect(h.hub.attach.mock.calls.length).toBe(attaches)
    expect(h.droppedCopies()).toEqual([])
  })

  it('Bridge off at start with no copy yet: the copy is not made', async () => {
    const h = harness()
    h.bridge.on = false
    const registry = h.open()
    await registry.reconcile()
    expect(registry.rows()).toEqual([])
    expect(existsSync(h.path)).toBe(false)
  })

  it('computers that can’t be known now (the engine starting, the roster unreadable): nothing changes', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const before = h.disk()
    h.roster.list = undefined
    await registry.reconcile()
    expect(registry.rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
    expect(h.disk()).toEqual(before)
    expect(h.droppedCopies()).toEqual([])
  })

  it('a computer not listed while it can’t be told gone (a v1 device, its roster unreadable): its bots and copies stay', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const before = h.disk()
    h.roster.list = []
    h.roster.unsure = (node) => node === h.node
    await registry.reconcile()
    expect(registry.rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
    expect(h.disk()).toEqual(before)
    // After a restart too.
    const after = h.open()
    await after.reconcile()
    expect(after.rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
    expect(h.disk()).toEqual(before)
    expect(h.droppedCopies()).toEqual([])
  })
})

describe('a computer removed while this one was not running', () => {
  it('loses its bots on the first pass: rows, chat copies and the Bridge’s copies of their streams', async () => {
    const h = harness()
    await h.listed(h.open())
    h.roster.list = []
    const after = h.open()
    await after.reconcile()
    expect(after.rows()).toEqual([])
    expect(h.disk()).toEqual({ feeds: [], chats: [] })
    await vi.waitFor(() => expect(h.droppedCopies().sort()).toEqual([PRIVATE_BOTS_SUBJECT, botChatSubject(KEEPER), botChatSubject(WRITER)].sort()))
  })

  it('takes its bots’ marks with it, also when no copy of any computer’s bots was ever written', async () => {
    const h = harness()
    const gone = `${newId('node')}:old-helper`
    const unsure = newId('node') as NodeId
    for (const ref of [`${h.node}:${KEEPER}`, gone, `${unsure}:art-helper`, 'own-bot']) h.marks.set(ref, 'pinned', true)
    h.roster.unsure = (node) => node === unsure
    h.online.clear()
    await h.open().reconcile()
    expect(h.disk().feeds).toEqual([])
    // A computer still listed, or one that can't be told gone now, keeps its bots' marks; so does this computer's own.
    const kept = [`${h.node}:${KEEPER}`, `${unsure}:art-helper`, 'own-bot'].sort()
    expect(Object.keys(h.marks.list()).sort()).toEqual(kept)
    expect(Object.keys(new BotMarksStore(join(h.path, '..')).list()).sort()).toEqual(kept)
  })
})

describe('this computer’s bot level on the other computer', () => {
  /**
   * Every move of the level (`nextGrant`): the state it starts from, what happens, where it ends and what the window
   * shows then. A failed read is never shown as a level.
   */
  const ASKING: GrantState = { kind: 'asking', id: 'a', trigger: 'full', shown: 'full' }
  const moves: Array<[string, GrantState, GrantEvent, GrantState, ReturnType<typeof shownGrant>]> = [
    ['a feed that carries it, from nothing', { kind: 'unknown' }, { type: 'fed', level: 'full' }, { kind: 'fed', level: 'full' }, { level: 'full' }],
    ['a feed that carries it, lowered', { kind: 'fed', level: 'full' }, { type: 'fed', level: 'use' }, { kind: 'fed', level: 'use' }, { level: 'use' }],
    ['a feed that carries it ends an ask', ASKING, { type: 'fed', level: 'full' }, { kind: 'fed', level: 'full' }, { level: 'full' }],
    ['an older feed at Full asks', { kind: 'unknown' }, { type: 'older', trigger: 'full', ask: 'b' }, { kind: 'asking', id: 'b', trigger: 'full' }, {}],
    ['an older feed at Use needs no ask', { kind: 'asked', level: 'full', trigger: 'full' }, { type: 'older', trigger: 'use', ask: 'b' }, { kind: 'asked', level: 'use', trigger: 'use' }, { level: 'use' }],
    ['an older feed at the level already asked', ASKING, { type: 'older', trigger: 'full', ask: 'b' }, ASKING, { level: 'full' }],
    ['an older feed asks again after a reopen, showing what it had', { kind: 'asked', level: 'full' }, { type: 'older', trigger: 'full', ask: 'b' }, { kind: 'asking', id: 'b', trigger: 'full', shown: 'full' }, { level: 'full' }],
    ['a computer that stops carrying it is asked', { kind: 'fed', level: 'full' }, { type: 'older', trigger: 'full', ask: 'b' }, { kind: 'asking', id: 'b', trigger: 'full', shown: 'full' }, { level: 'full' }],
    ['the ask answered', ASKING, { type: 'answered', id: 'a', level: 'use' }, { kind: 'asked', level: 'use', trigger: 'full' }, { level: 'use' }],
    ['an answer to an older ask', ASKING, { type: 'answered', id: 'old', level: 'off' }, ASKING, { level: 'full' }],
    ['the ask failed: unreadable, never Use', { kind: 'asking', id: 'a', trigger: 'full' }, { type: 'unanswered', id: 'a', problem: 'no_answer' }, { kind: 'unreadable', problem: 'no_answer', trigger: 'full' }, { problem: 'no_answer' }],
    ['the ask after a refusal failed: Use stands', { kind: 'asking', id: 'a', trigger: 'refused:a', shown: 'use', known: 'use' }, { type: 'unanswered', id: 'a', problem: 'busy' }, { kind: 'asked', level: 'use', trigger: 'refused:a' }, { level: 'use' }],
    ['a failure of an older ask', ASKING, { type: 'unanswered', id: 'old', problem: 'offline' }, ASKING, { level: 'full' }],
    ['a refusal where the feed carries it: Use, nothing asked', { kind: 'fed', level: 'full' }, { type: 'refusedFull', ask: 'c' }, { kind: 'fed', level: 'use' }, { level: 'use' }],
    ['a refusal from an older computer: Use, asked again', { kind: 'asked', level: 'full', trigger: 'full' }, { type: 'refusedFull', ask: 'c' }, { kind: 'asking', id: 'c', trigger: 'refused:c', shown: 'use', known: 'use' }, { level: 'use' }],
    ['a reopen keeps what is shown, to be asked again', { kind: 'unreadable', problem: 'denied', trigger: 'full' }, { type: 'reopened' }, { kind: 'unreadable', problem: 'denied' }, { problem: 'denied' }],
    ['a reopen leaves a feed that carries it', { kind: 'fed', level: 'full' }, { type: 'reopened' }, { kind: 'fed', level: 'full' }, { level: 'full' }],
    ['forgotten', { kind: 'fed', level: 'full' }, { type: 'forgotten' }, { kind: 'unknown' }, {}]
  ]
  it.each(moves)('%s', (_name, state, event, next, shown) => {
    expect(nextGrant(state, event)).toEqual(next)
    expect(shownGrant(next)).toEqual(shown)
  })

  const levelOf = (registry: RemoteBotRegistry, node: NodeId) => ({ level: registry.levelOn(node), problem: registry.levelProblemOn(node) })
  const asks = (h: ReturnType<typeof harness>) => h.client.rpc.mock.calls.filter(([method]) => method === 'bridge.access.mine').length
  const opened = async (h: ReturnType<typeof harness>) => {
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    return registry
  }

  it('is the grant its feed carries, taken as each snapshot changes it, with nothing asked', async () => {
    const h = harness()
    // Asking would fail: only the feed can say Full.
    h.access.error = new NetError('deadline_exceeded')
    const registry = await opened(h)
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full', grant: 'full' } })
    expect(levelOf(registry, h.node)).toEqual({ level: 'full', problem: undefined })
    // Its grant there lost write: Use, though the device's level there is still Full.
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full', grant: 'use' } })
    expect(levelOf(registry, h.node)).toEqual({ level: 'use', problem: undefined })
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full', grant: 'full' } })
    expect(levelOf(registry, h.node).level).toBe('full')
    expect(asks(h)).toBe(0)
  })

  // A computer whose feed carries only the device's level is asked; an ask that fails says why, and is never Use.
  it.each([
    ['deadline_exceeded', 'no_answer'],
    ['peer_offline', 'offline'],
    ['rate_limited', 'busy'],
    ['forbidden', 'denied'],
    ['internal', 'unknown']
  ] as const)('from an older computer, an ask that fails with %s leaves it unknown, saying %s', async (code, problem) => {
    const h = harness()
    // A busy refusal as the link gives it up: after it already tried again quietly for the whole time it may.
    h.access.error = code === 'rate_limited' ? new NetError(code, undefined, { details: { waitedMs: engineLimits().busyRetryMs } }) : new NetError(code)
    const registry = await opened(h)
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full' } })
    await vi.waitFor(() => expect(levelOf(registry, h.node)).toEqual({ level: undefined, problem }))
    // Answered when the level its feed carries changes: the problem is over.
    h.access.error = undefined
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'use' } })
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full' } })
    await vi.waitFor(() => expect(levelOf(registry, h.node)).toEqual({ level: 'full', problem: undefined }))
  })

  it('a refusal there for its bot level greys setup at once; a feed that carries the level is not asked, and its next snapshot says the level', async () => {
    const h = harness()
    const registry = await opened(h)
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full', grant: 'full' } })
    registry.levelRefused(h.node)
    expect(levelOf(registry, h.node)).toEqual({ level: 'use', problem: undefined })
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER, WRITER), level: 'full', grant: 'full' } })
    expect(levelOf(registry, h.node).level).toBe('full')
    expect(asks(h)).toBe(0)
  })

  it('a refusal there for its bot level, from an older computer, is asked again, and stays Use when that ask fails', async () => {
    const h = harness()
    const registry = await opened(h)
    h.feed().update({ kind: 'snapshot', value: { ...feedOf(KEEPER), level: 'full' } })
    await vi.waitFor(() => expect(levelOf(registry, h.node).level).toBe('full'))
    h.access.error = new NetError('deadline_exceeded')
    registry.levelRefused(h.node)
    expect(levelOf(registry, h.node)).toEqual({ level: 'use', problem: undefined })
    await vi.waitFor(() => expect(asks(h)).toBe(2))
    await new Promise((resolve) => setImmediate(resolve))
    expect(levelOf(registry, h.node)).toEqual({ level: 'use', problem: undefined })
  })
})

/**
 * Where another computer's bots feed stands here (`FeedState`), one state at a time: every move is `nextFeed`'s, and the
 * registry moves it on what happens to the computer and its feed. Bots here read it for `bot_list` (`reach`).
 */
describe('where a computer’s bots feed stands', () => {
  const states: FeedState[] = [{ kind: 'away' }, { kind: 'opening' }, { kind: 'live' }, { kind: 'failing', code: 'stream_reset' }, { kind: 'refused', code: 'forbidden' }]
  const events: FeedEvent[] = [{ type: 'reached' }, { type: 'unreached' }, { type: 'snapshot' }, { type: 'failed', code: 'stream_closed' }, { type: 'refused', code: 'forbidden' }]
  /** Every state by every event: the one place a feed's state changes. */
  const expected: Record<FeedState['kind'], Record<FeedEvent['type'], FeedState['kind']>> = {
    away: { reached: 'opening', unreached: 'away', snapshot: 'live', failed: 'away', refused: 'refused' },
    opening: { reached: 'opening', unreached: 'away', snapshot: 'live', failed: 'failing', refused: 'refused' },
    live: { reached: 'live', unreached: 'away', snapshot: 'live', failed: 'failing', refused: 'refused' },
    failing: { reached: 'failing', unreached: 'away', snapshot: 'live', failed: 'failing', refused: 'refused' },
    refused: { reached: 'refused', unreached: 'away', snapshot: 'live', failed: 'failing', refused: 'refused' }
  }
  for (const state of states)
    for (const event of events)
      it(`${state.kind} + ${event.type} → ${expected[state.kind][event.type]}`, () => {
        const next = nextFeed(state, event)
        expect(next.kind).toBe(expected[state.kind][event.type])
        // A failure keeps its code, and a reached computer that already moved on keeps where it stands.
        if (next.kind === 'failing' || next.kind === 'refused') expect(next.code).toBe(event.type === 'failed' || event.type === 'refused' ? event.code : (state as { code: string }).code)
      })

  const reach = (registry: RemoteBotRegistry) => registry.reach().map((c) => ({ feed: c.feed.kind, bots: c.bots }))

  it('moves as the computer comes and goes, its feed lists bots, ends or is refused', async () => {
    const h = harness()
    const registry = h.open()
    // Known from the roster before its first look: away.
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    expect(reach(registry)).toEqual([{ feed: 'opening', bots: 0 }])
    h.feed().update({ kind: 'snapshot', value: feedOf() })
    // Live, listing nothing: no bot there lets this computer reach it.
    expect(reach(registry)).toEqual([{ feed: 'live', bots: 0 }])
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    expect(reach(registry)).toEqual([{ feed: 'live', bots: 1 }])
    // The feed ends while the computer is reached: failing, its bots kept, and opened again.
    h.refuse.feed = BOTS_OFF
    h.feed().error('stream_closed')
    await vi.waitFor(() => expect(reach(registry)).toEqual([{ feed: 'refused', bots: 0 }]))
    expect(registry.state()[0]!.feed).toEqual({ kind: 'refused', code: 'computer_forbidden' })
    // It goes away, and comes back to a feed that opens again.
    h.away(registry)
    expect(reach(registry)).toEqual([{ feed: 'away', bots: 0 }])
    h.refuse.feed = undefined
    h.online.add(h.node)
    // A session that opens asks the feed again at once, whatever the wait after the no.
    registry.nodeOnline(h.node)
    await vi.waitFor(() => expect(reach(registry)).toEqual([{ feed: 'opening', bots: 0 }]))
    await vi.waitFor(() => expect(h.hub.attach.mock.calls.length).toBeGreaterThanOrEqual(3))
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    expect(reach(registry)).toEqual([{ feed: 'live', bots: 1 }])
  })

  it('a feed this computer can’t read is failing, its bots kept, until it is read again', async () => {
    const h = harness()
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    h.refuse.local = new NetError('stream_unknown', 'The Bridge lost its copy.')
    h.feed().error('stream_reset')
    await vi.waitFor(() => expect(registry.state()[0]!.feed).toEqual({ kind: 'failing', code: 'stream_unknown' }))
    expect(reach(registry)).toEqual([{ feed: 'failing', bots: 1 }])
    expect(registry.rows()[0]!.offline).toBeUndefined()
  })
})

/**
 * A feed or a chat of another computer opens through `RoutedClient.callBot`, gated on the computer's one status: what
 * else says the computer is reached does not decide. Still connecting, the open waits for it; offline, cut off for its
 * version or no longer letting this one in, it is refused with that kind and nothing is sent.
 */
describe('a computer’s status gates its bots feed and chats', () => {
  const opens = (h: ReturnType<typeof harness>, method: string) => h.client.rpc.mock.calls.filter(([each]) => each === method).length

  it('a feed to a computer still connecting waits for it, then opens', async () => {
    const h = harness()
    h.setStatus('connecting')
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.hub.attach).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(opens(h, 'bridge.bots.open')).toBe(0)
    expect(h.feed()).toBeUndefined()
    h.setStatus('online')
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    expect(opens(h, 'bridge.bots.open')).toBe(1)
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    expect(reachOf(registry)).toEqual({ feed: 'live', bots: 1 })
  })

  it('a feed to a computer cut off for its version is refused with its kind, nothing sent: its bots stay, offline', async () => {
    const h = harness()
    await h.listed(h.open())
    h.online.add(h.node)
    h.setStatus('update', { side: 'there' } as never)
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(registry.state()[0]!.feed).toEqual({ kind: 'away' }))
    expect(opens(h, 'bridge.bots.open')).toBe(1)
    expect(registry.rows().map((bot) => [bot.botId, bot.offline])).toEqual([[KEEPER, true], [WRITER, true]])
    expect(h.hub.dropCopy).not.toHaveBeenCalled()
  })

  it('a feed to a computer that no longer lets this one in is refused, nothing sent, and its bots go', async () => {
    const h = harness()
    await h.listed(h.open())
    h.online.add(h.node)
    h.setStatus('denied')
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(registry.state()[0]!.feed).toEqual({ kind: 'refused', code: 'computer_forbidden' }))
    expect(opens(h, 'bridge.bots.open')).toBe(1)
    expect(registry.rows()).toEqual([])
  })

  it('a chat of a computer that went offline is refused with computer_offline, nothing sent, and the bot and its copy stay', async () => {
    const h = harness()
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    h.setStatus('offline')
    await expect(registry.chats.open(h.node, KEEPER)).rejects.toMatchObject({ code: 'computer_offline' })
    expect(opens(h, 'bridge.bot.open')).toBe(0)
    expect(registry.rows().map((bot) => bot.botId)).toEqual([KEEPER])
  })

  it('a chat of a computer still connecting waits for it, then opens', async () => {
    const h = harness()
    const registry = h.open()
    await registry.reconcile()
    await vi.waitFor(() => expect(h.feed()).toBeDefined())
    h.feed().update({ kind: 'snapshot', value: feedOf(KEEPER) })
    h.setStatus('connecting')
    const opening = registry.chats.open(h.node, KEEPER)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(opens(h, 'bridge.bot.open')).toBe(0)
    h.setStatus('online')
    await opening
    expect(opens(h, 'bridge.bot.open')).toBe(1)
    expect(h.chat(KEEPER)).toBeDefined()
  })
})

const reachOf = (registry: RemoteBotRegistry) => {
  const [c] = registry.reach()
  return { feed: c!.feed.kind, bots: c!.bots }
}
