/**
 * The bots of other computers on the viewing computer (`RemoteBotRegistry`, `RemoteBotChats`, and what a window hears
 * through `AttachedBots`), over the real copy on disk (`SqliteRemoteBots`) and the real live views of a scripted bot
 * computer (`otherComputer`): what holds when the connection drops in the middle of a reply, the computer goes offline
 * or restarts, or takes its bots away. What the disk holds is read through a second store on the same file, as a restart
 * would read it. The same over two real daemons is `tests/netEngine/checks/remoteBotCopies.test.ts`.
 */
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BotChip } from '../../../../src/shared/bots/personal/chat'
import type { BotLevel } from '../../../../src/shared/net/local'
import { NetError, newId, type NodeId } from '../../../../src/shared/net'
import { BotMarksStore } from '../../../../src/mms/bots/marks/BotMarksStore'
import { botsFeedSource, botStreamSource, type BotStreamsServices } from '../../../../src/mms/bridge/live/bots'
import { AttachedBots } from '../../../../src/mms/bridge/routed/attachedBots'
import { otherComputerStatus } from '../../../../src/mms/bridge/routed/otherComputersBots'
import { RemoteBotRegistry } from '../../../../src/mms/bridge/routed/RemoteBotRegistry'
import { RemoteBotFiles } from '../../../../src/mms/bridge/routed/remoteBotFiles'
import { SqliteRemoteBots, type RemoteBotCopyLimits } from '../../../../src/mms/bridge/routed/remoteBotStore'
import { LiveView } from '../../../../src/mms/bridge/live/LiveView'
import { otherComputer } from '../live/otherComputer'
import { readSource } from '../live/readSource'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean()
})

const KEEPER = 'bot-keeper'
const WRITER = 'bot-writer'
/** Longer than anything here takes, shorter than a reader waits before it asks again on its own after a second try. */
const soon = { timeout: 5_000, interval: 5 }

/** The bots of the other computer and what they do. */
function botsThere() {
  const events = new EventEmitter()
  /** The last message of the thread each running turn writes in. */
  const running = new Map<string, object>()
  const orchestrator = Object.assign(new EventEmitter(), {
    isTurnActive: (threadId: string) => running.has(threadId),
    getMessages: (threadId: string) => [running.get(threadId)!]
  })
  const bots = [KEEPER, WRITER].map((id) => ({ id, name: id, stateText: 'Idle', homeThreadId: `home-${id}` }))
  const messages = new Map<string, any[]>()
  const chips = new Map<string, BotChip>()
  const access = { level: 'use' as BotLevel, grant: undefined as BotLevel | undefined, hidden: new Set<string>(), broken: false }
  const reach = new EventEmitter()
  const services = {
    orchestrator,
    personalBots: {
      events,
      service: {
        list: () => {
          if (access.broken) throw new Error('The bots database is locked.')
          return { bots: [...bots] }
        },
        summary: (id: string) => {
          const bot = bots.find((each) => each.id === id)
          if (!bot) throw new Error('No such bot.')
          return bot
        },
        chatList: (id: string) => ({ messages: [...(messages.get(id) ?? [])], more: false })
      },
      liveActivity: (id: string) => (chips.has(id) ? { chip: chips.get(id) } : undefined),
      feedTelling: () => ({ readSeq: 0, attention: [] })
    },
    botReach: {
      canReach: (id: string) => !access.hidden.has(id),
      level: () => access.level,
      grant: () => access.grant ?? access.level,
      hiddenFor: () => (id: string) => access.hidden.has(id),
      onChange: (listener: () => void) => {
        reach.on('changed', listener)
        return () => reach.off('changed', listener)
      }
    }
  } as unknown as BotStreamsServices
  return {
    services,
    access,
    bots,
    /** What this device may do there changed (`access`). */
    accessChanged: () => void reach.emit('changed'),
    delete: (id: string) => {
      bots.splice(bots.findIndex((bot) => bot.id === id), 1)
      events.emit('changed', { botId: id })
    },
    /** The bot (or the owner there) posts a message, or changes one it posted. */
    post: (id: string, seq: number, text = `message ${seq}`, author: 'bot' | 'owner' = 'bot') => {
      const message = { id: `bm_${seq}`, seq, at: new Date(1_700_000_000_000 + seq).toISOString(), author, kind: 'reply', text, chips: [] }
      // What it wrote is posted: its turn writes no more.
      if (author === 'bot') running.delete(`home-${id}`)
      messages.set(id, [...(messages.get(id) ?? []).filter((each) => each.id !== message.id), message].sort((a, b) => a.seq - b.seq))
      events.emit('message', { botId: id, message })
    },
    /** The bot writes: a message of its turn begins (`begin`), or its text grows. */
    write: (id: string, messageId: string, text: string, begin = false) => {
      const message = { id: messageId, role: 'assistant', content: text, streaming: true, timestamp: '2026-11-07T09:00:00.000Z' }
      running.set(`home-${id}`, message)
      orchestrator.emit(begin ? 'thread-message' : 'thread-message-updated', { threadId: `home-${id}`, message })
    },
    chip: (id: string, chip: BotChip | null) => {
      if (chip) chips.set(id, chip)
      else chips.delete(id)
      events.emit('activity', { botId: id, activationId: 'act_1', chip })
    },
    /** As `BridgeProfileService.admitLiveView` decides it. */
    may: (subject: { kind: string; botId?: string }) => {
      if (access.level === 'off') throw new NetError('forbidden')
      if (subject.kind === 'bot' && (access.hidden.has(subject.botId!) || !bots.some((bot) => bot.id === subject.botId))) throw new NetError('stream_unknown')
    }
  }
}

function harness(options: { limits?: Partial<RemoteBotCopyLimits> } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'remote-bots-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const path = join(dir, 'bots', 'other-computers.db')
  const there = botsThere()
  /** A chat the computer refuses while its list still names the bot. */
  const refusedChats = new Set<string>()
  const computer = otherComputer({
    source: (subject) => ({
      source: subject.kind === 'bots' ? botsFeedSource(there.services, 'reader') : botStreamSource(there.services, 'reader', subject.botId!)
    }),
    may: (subject) => {
      there.may(subject)
      if (subject.kind === 'bot' && refusedChats.has(subject.botId!)) throw new NetError('stream_unknown')
    }
  })
  cleanups.push(() => computer.close())
  const { node } = computer
  const offAccess = there.services.botReach!.onChange(() => computer.recheck())
  const recheck = () => computer.recheck()
  there.services.personalBots!.events.on('changed', recheck)
  cleanups.push(() => offAccess())
  const roster: { list: Array<{ node: NodeId; name: string }> | undefined; unsure?: (node: NodeId) => boolean } = { list: [{ node, name: 'Mac mini' }] }
  const bridge = { on: true }
  const clock = { at: 1_000_000, now: () => clock.at }
  const alternate = new Set<NodeId>()
  const stores: SqliteRemoteBots[] = []
  /** What this computer marks on bots: a bot lost here takes its marks with it. */
  const marks = new BotMarksStore(join(dir, 'bots'))
  /** The copies of the files their chats show: a bot lost here takes them with it. */
  const files = new RemoteBotFiles({ folder: join(dir, 'bots', 'remote-files'), read: async () => { throw new Error('not read here') }, enabled: () => false })
  const open = (): RemoteBotRegistry => {
    const store = new SqliteRemoteBots(path, Date, options.limits)
    stores.push(store)
    const registry = new RemoteBotRegistry({
      alternateRoutes: () => alternate,
      client: computer.routed,
      store,
      computers: () => roster.list && { computers: roster.list, ...(roster.unsure ? { unsure: roster.unsure } : {}) },
      enabled: () => bridge.on,
      clock,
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
  /** The rows as a window lists them: each bot, and whether it is offline. */
  const rows = (registry: RemoteBotRegistry) => registry.rows().map((bot) => [bot.botId, bot.offline === true])
  const texts = (registry: RemoteBotRegistry, botId = KEEPER) => registry.chats.messages(node, botId).map((each) => each.text)
  /** A window that shows KEEPER's chat, and all it hears of it, in order. */
  const window = (registry: RemoteBotRegistry) => {
    const heard: Array<{ type: string; data: any }> = []
    const attached = new AttachedBots({ chats: registry.chats, emit: (type, data) => void heard.push({ type, data }) })
    cleanups.push(() => attached.close())
    attached.focus('window-1', node, KEEPER)
    /** The texts of a reply being written, and `=` before each message posted, as they came. */
    const story = () =>
      heard.flatMap(({ type, data }) =>
        type === 'bots.reply' && data.text ? [data.text as string]
        : type === 'bots.message' && data.message.author === 'bot' ? [`=${data.message.text}`]
        : data.reread ? ['reread']
        : [])
    return { heard, attached, story }
  }
  /** Reads the bots there and KEEPER's chat, which has two messages; the chat is let go again. */
  const listed = async (registry: RemoteBotRegistry) => {
    there.post(KEEPER, 1)
    there.post(KEEPER, 2)
    registry.reconcile()
    await computer.connect()
    await vi.waitFor(() => expect(rows(registry)).toEqual([[KEEPER, false], [WRITER, false]]), soon)
    const chat = registry.chats.open(node, KEEPER)
    await vi.waitFor(() => expect(texts(registry)).toEqual(['message 1', 'message 2']), soon)
    chat.close()
  }
  return { ...computer, computer, there, refusedChats, roster, bridge, clock, alternate, marks, files, dir, path, open, disk, rows, texts, window, listed, store: () => stores.at(-1)! }
}
type Harness = ReturnType<typeof harness>

describe('the bots of another computer', () => {
  it('stay listed while their computer is away, marked offline only then, with the chat copy readable, also after a restart here', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    // The connection alone is lost: nothing says the computer is offline, so nothing here does.
    h.drop()
    await vi.waitFor(() => expect(registry.reach()).toMatchObject([{ state: 'catching_up', bots: 2 }]), soon)
    expect(h.rows(registry)).toEqual([[KEEPER, false], [WRITER, false]])
    h.away()
    expect(h.rows(registry)).toEqual([[KEEPER, true], [WRITER, true]])
    expect(h.texts(registry)).toEqual(['message 1', 'message 2'])
    expect(h.disk()).toEqual({ feeds: [{ node: h.node, bots: [KEEPER, WRITER] }], chats: [expect.objectContaining({ node: h.node, bot: KEEPER, messages: 2 })] })
    // This computer restarts meanwhile: read from disk on first use, before anything is asked.
    const asked = h.asked.length
    const after = h.open()
    expect(after.rows().map((bot) => [bot.id, bot.offline])).toEqual([[`${h.node}:${KEEPER}`, true], [`${h.node}:${WRITER}`, true]])
    expect(h.texts(after)).toEqual(['message 1', 'message 2'])
    after.reconcile()
    expect(h.asked).toHaveLength(asked)
    // Back: listed live at once, not at the next pass.
    await h.connect()
    await vi.waitFor(() => expect([h.rows(registry), h.rows(after)]).toEqual([[[KEEPER, false], [WRITER, false]], [[KEEPER, false], [WRITER, false]]]), soon)
  })

  it('hides an alternate route without forgetting its bots, marks or chat', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const saved = h.disk()
    h.alternate.add(h.node)
    registry.reconcile()
    expect(registry.displayRows()).toEqual([])
    expect(registry.rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
    expect(registry.row(h.node, KEEPER)?.botId).toBe(KEEPER)
    expect(registry.computers()).toEqual([])
    expect(h.disk()).toEqual(saved)
    h.alternate.clear()
    expect(registry.displayRows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
  })

  it('too many to keep on disk are not kept there, so a restart does not list bots that may be gone', async () => {
    const h = harness({ limits: { feedBytes: 300 } })
    const registry = h.open()
    h.there.access.hidden.add(WRITER)
    registry.reconcile()
    await h.connect()
    await vi.waitFor(() => expect(h.rows(registry)).toEqual([[KEEPER, false]]), soon)
    h.away()
    expect(h.disk().feeds).toHaveLength(1)
    for (const id of ['bot-a', 'bot-b', 'bot-c']) h.there.bots.push({ id, name: id, stateText: 'Idle', homeThreadId: id })
    await h.connect()
    h.there.accessChanged()
    await vi.waitFor(() => expect(h.rows(registry)).toHaveLength(4), soon)
    h.away()
    expect(h.disk().feeds).toEqual([])
  })
})

describe('what a computer sends of its bots', () => {
  const reader = newId('node')

  it('has the reply so far for the first device that opens the chat in the middle of it', () => {
    const there = botsThere()
    there.write(KEEPER, 'm1', 'Once upon', true)
    there.write(KEEPER, 'm1', 'Once upon a time')
    const read = () => (readSource(botStreamSource(there.services, reader, KEEPER)) as { replies: Array<{ text?: string }> }).replies
    expect(read()).toEqual([expect.objectContaining({ messageId: 'm1', text: 'Once upon a time', added: false })])
    // The turn is over: what it said last is a message, no reply being written.
    there.services.orchestrator.isTurnActive = () => false
    expect(read()).toEqual([])
  })

  it('never names a bot in its feed that the device lost, even to one that is only a moment behind', async () => {
    const there = botsThere()
    const view = new LiveView(botsFeedSource(there.services, reader))
    const { batch } = await view.batch(reader, undefined)
    there.access.hidden.add(WRITER)
    there.accessChanged()
    const after = await view.batch(reader, batch.at)
    expect(JSON.stringify(after.batch)).toContain(KEEPER)
    expect(JSON.stringify(after.batch)).not.toContain(WRITER)
    view.close()
  })
})

/** Every way this computer loses bots of another computer, and which: rows, chat copies, marks and files go at once. */
const losses: Array<{ name: string; lost: string[]; lose(h: Harness, registry: RemoteBotRegistry): void }> = [
  { name: 'that computer sets its bot level to Off', lost: [KEEPER, WRITER], lose: (h) => { h.there.access.level = 'off'; h.there.accessChanged() } },
  { name: 'that computer no longer lets this one in', lost: [KEEPER, WRITER], lose: (h) => { h.drop(); h.setStatus('denied') } },
  { name: 'it leaves the user’s computers', lost: [KEEPER, WRITER], lose: (h, registry) => { h.roster.list = []; registry.reconcile() } },
  { name: 'the bot’s Devices leave this computer out', lost: [KEEPER], lose: (h) => { h.there.access.hidden.add(KEEPER); h.there.accessChanged() } },
  { name: 'the bot is deleted there', lost: [KEEPER], lose: (h) => h.there.delete(KEEPER) },
  {
    name: 'the bot is deleted there while this computer is away',
    lost: [KEEPER],
    lose: (h) => { h.away(); h.there.delete(KEEPER); void h.connect() }
  }
]

describe('losing bots of another computer', () => {
  for (const loss of losses)
    it(`drops ${loss.lost.length > 1 ? 'every bot' : 'the bot'}, row and chat copy, on disk too, when ${loss.name}`, async () => {
      const h = harness()
      const registry = h.open()
      await h.listed(registry)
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
      const copies = new Map<string, string>()
      for (const botId of [KEEPER, WRITER]) {
        h.files.seed(h.node, botId, 'images/picture.png', 'picture.png', picture)
        copies.set(botId, (await h.files.fetch(h.node, botId, 'images/picture.png')).path)
      }

      loss.lose(h, registry)
      const kept = [KEEPER, WRITER].filter((id) => !loss.lost.includes(id))
      await vi.waitFor(() => expect(registry.rows().map((bot) => bot.botId)).toEqual(kept), soon)
      // The lost bots' pictures go with them; a bot kept keeps its own.
      for (const [botId, copy] of copies) expect(existsSync(copy), botId).toBe(kept.includes(botId))
      // The lost bots' marks go with them, on disk too; every other bot keeps its own.
      expect(Object.keys(new BotMarksStore(join(h.path, '..')).list()).sort()).toEqual([...kept.map((id) => `${h.node}:${id}`), elsewhere, 'own-bot'].sort())
      expect(h.texts(registry)).toEqual([])
      // On disk, at once: what a restart would read.
      const disk = h.disk()
      expect(disk.chats).toEqual([])
      expect(disk.feeds.flatMap((entry) => entry.bots)).toEqual(kept)
      expect(h.open().rows().map((bot) => bot.botId)).toEqual(kept)
    })

  it('is tried again on the next pass when the disk refuses it, and what it holds is never listed meanwhile', async () => {
    const h = harness()
    await h.listed(h.open())
    h.away()
    const registry = h.open()
    const store = h.store()
    // It left the user's computers while this one was not running, and the disk is full now.
    const dropComputer = vi.spyOn(store, 'dropComputer').mockImplementation(() => {
      throw new Error('disk full')
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    h.roster.list = []
    registry.reconcile()
    expect(registry.rows()).toEqual([])
    expect(registry.pendingDropNodes()).toEqual([h.node])
    dropComputer.mockRestore()
    registry.reconcile()
    expect(registry.pendingDropNodes()).toEqual([])
    expect(h.disk()).toEqual({ feeds: [], chats: [] })
  })

  it('takes the marks of its bots with it, also when no copy of any computer’s bots was ever written', () => {
    const h = harness()
    const gone = `${newId('node')}:old-helper`
    const unsure = newId('node') as NodeId
    for (const ref of [`${h.node}:${KEEPER}`, gone, `${unsure}:art-helper`, 'own-bot']) h.marks.set(ref, 'pinned', true)
    h.roster.unsure = (node) => node === unsure
    h.open().reconcile()
    // A computer still listed, or one that can't be told gone now, keeps its bots' marks; so does this computer's own.
    const kept = [`${h.node}:${KEEPER}`, `${unsure}:art-helper`, 'own-bot'].sort()
    expect(Object.keys(new BotMarksStore(join(h.path, '..')).list()).sort()).toEqual(kept)
  })
})

describe('what does not forget another computer’s bots', () => {
  /** With how that computer’s bots stand here then. */
  const failures: Array<[string, string, (h: Harness, registry: RemoteBotRegistry) => void]> = [
    ['Bridge goes off here', 'offline', (h, registry) => { h.bridge.on = false; registry.reconcile() }],
    ['the computers can’t be known now', 'live', (h, registry) => { h.roster.list = undefined; registry.reconcile() }],
    ['it is not listed, but can’t be told gone', 'live', (h, registry) => { h.roster.list = []; h.roster.unsure = (node) => node === h.node; registry.reconcile() }],
    ['its Mousse needs an update', 'refused', (h) => { h.drop(); h.setStatus('update', { side: 'there' } as never) }],
    ['Mousse restarts there', 'catching_up', (h) => h.restart()],
    ['its bots can’t be read there for a moment', 'catching_up', (h) => { h.there.access.broken = true; h.restart(); void h.connect() }]
  ]
  it.each(failures)('%s', async (_name, state, fail) => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    // Away once, so what it lists is on disk, as it is a moment after it came.
    h.away()
    await h.connect()
    await vi.waitFor(() => expect(registry.reach()).toMatchObject([{ state: 'live' }]), soon)
    h.marks.set(`${h.node}:${KEEPER}`, 'pinned', true)
    const before = h.disk()
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    fail(h, registry)
    await vi.waitFor(() => expect(registry.reach()).toMatchObject([{ state }]), soon)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(registry.rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
    expect(h.texts(registry)).toEqual(['message 1', 'message 2'])
    expect(h.disk().chats).toEqual(before.chats)
    expect(h.marks.list()).toHaveProperty([`${h.node}:${KEEPER}`])
    // What is on disk for it stays too: a restart here lists them.
    expect(h.open().rows().map((bot) => bot.botId)).toEqual([KEEPER, WRITER])
    // Over: listed live again.
    h.there.access.broken = false
    h.bridge.on = true
    h.roster.list = [{ node: h.node, name: 'Mac mini' }]
    registry.reconcile()
    await h.connect()
    await vi.waitFor(() => expect(registry.reach()).toMatchObject([{ state: 'live', bots: 2 }]), soon)
    expect(h.rows(registry)).toEqual([[KEEPER, false], [WRITER, false]])
  })
})

describe('how a computer’s bots stand here', () => {
  it('follows its feed: asked for, live, caught up again, refused with why, and offline only when the computer is', async () => {
    const h = harness()
    const registry = h.open()
    const stands = () => registry.reach().map((c) => [c.state, c.code, otherComputerStatus(c)])[0]
    registry.reconcile()
    expect(stands()).toEqual(['offline', undefined, 'offline'])
    h.setStatus('connecting')
    expect(stands()).toEqual(['loading', undefined, 'connecting'])
    h.there.access.hidden = new Set([KEEPER, WRITER])
    await h.connect()
    await vi.waitFor(() => expect(stands()).toEqual(['live', undefined, 'none_shared']), soon)
    h.there.access.hidden.clear()
    h.there.accessChanged()
    await vi.waitFor(() => expect(stands()).toEqual(['live', undefined, 'reached']), soon)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    h.there.access.level = 'off'
    h.there.accessChanged()
    await vi.waitFor(() => expect(stands()).toEqual(['refused', 'forbidden', 'no_access']), soon)
    // Given back: nothing there says so to a device that reads nothing, so it is asked again after a while.
    h.there.access.level = 'use'
    h.there.accessChanged()
    registry.reconcile()
    expect(stands()![0]).toBe('refused')
    h.clock.at += 60_000
    registry.reconcile()
    await vi.waitFor(() => expect(h.rows(registry)).toEqual([[KEEPER, false], [WRITER, false]]), soon)
  })

  it('has this computer’s level there as its feed says it, lowered at once by a refusal there', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    expect(registry.levelOn(h.node)).toBe('use')
    h.there.access.level = 'full'
    h.there.accessChanged()
    await vi.waitFor(() => expect(registry.levelOn(h.node)).toBe('full'), soon)
    // Its grant there lost write: Use, though the device's level there is still Full.
    h.there.access.grant = 'use'
    h.there.accessChanged()
    await vi.waitFor(() => expect(registry.levelOn(h.node)).toBe('use'), soon)
    h.there.access.grant = 'full'
    h.there.accessChanged()
    await vi.waitFor(() => expect(registry.levelOn(h.node)).toBe('full'), soon)
    registry.levelRefused(h.node)
    expect(registry.levelOn(h.node)).toBe('use')
  })
})

describe('a bot’s chat', () => {
  it('keeps its messages, each changed one in its place, and never a display-only note', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const { heard } = h.window(registry)
    await vi.waitFor(() => expect(registry.chats.live(h.node, KEEPER)).toBe(true), soon)
    h.there.post(KEEPER, 3)
    h.there.post(KEEPER, 2, 'edited')
    h.there.chip(KEEPER, { icon: 'read', text: 'Reading' })
    h.there.write(KEEPER, 'msg_1', 'The servers')
    await vi.waitFor(() => expect(heard.filter(({ type }) => type === 'bots.reply').map(({ data }) => [data.botId, data.text])).toEqual([[`${h.node}:${KEEPER}`, 'The servers']]), soon)
    expect(heard.some(({ type, data }) => type === 'bots.activity' && data.chip?.text === 'Reading')).toBe(true)
    expect(h.texts(registry)).toEqual(['message 1', 'edited', 'message 3'])
  })

  it('goes on after a connection that dropped in the middle of a reply: the reply posted meanwhile, then the next one, never the older text again', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const { story } = h.window(registry)
    await vi.waitFor(() => expect(registry.chats.live(h.node, KEEPER)).toBe(true), soon)
    h.there.write(KEEPER, 'msg_1', 'The', true)
    await vi.waitFor(() => expect(story()).toContain('The'), soon)
    const from = story().length
    h.drop()
    h.there.write(KEEPER, 'msg_1', 'The servers are')
    h.there.post(KEEPER, 3, 'The servers are up.')
    h.there.write(KEEPER, 'msg_2', 'Now the', true)
    await h.connect()
    await vi.waitFor(() => expect(story()).toContain('Now the'), soon)
    h.there.write(KEEPER, 'msg_2', 'Now the backups')
    await vi.waitFor(() => expect(story()).toContain('Now the backups'), soon)
    expect(story().slice(from)).toEqual(['=The servers are up.', 'Now the', 'Now the backups'])
    expect(h.texts(registry)).toEqual(['message 1', 'message 2', 'The servers are up.'])
  })

  it('goes on after Mousse restarted there in the middle of a reply: the window reads the chat again and has the newest', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const { story } = h.window(registry)
    await vi.waitFor(() => expect(registry.chats.live(h.node, KEEPER)).toBe(true), soon)
    h.there.write(KEEPER, 'msg_1', 'The', true)
    await vi.waitFor(() => expect(story()).toContain('The'), soon)
    const from = story().length
    h.restart()
    h.there.post(KEEPER, 3, 'The servers are up.')
    await h.connect()
    await vi.waitFor(() => expect(story().slice(from)).toEqual(['reread']), soon)
    // The copy has it before the window is told to read it.
    expect(h.texts(registry)).toEqual(['message 1', 'message 2', 'The servers are up.'])
    h.there.write(KEEPER, 'msg_2', 'Now the', true)
    await vi.waitFor(() => expect(story().slice(from)).toEqual(['reread', 'Now the', 'Now the']), soon)
  })

  it('shows a reply already being written to a window that opens it, the first one or one more, and none once it is posted', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const { story, heard, attached } = h.window(registry)
    await vi.waitFor(() => expect(registry.chats.live(h.node, KEEPER)).toBe(true), soon)
    attached.unfocus('window-1', h.node, KEEPER)
    await vi.waitFor(() => expect(h.reading().map((subject) => subject.kind)).toEqual(['bots']), soon)
    h.there.write(KEEPER, 'msg_1', 'The servers')
    expect(story()).toEqual(['reread'])
    attached.focus('window-2', h.node, KEEPER)
    await vi.waitFor(() => expect(story()).toEqual(['reread', 'reread', 'The servers']), soon)
    attached.focus('window-3', h.node, KEEPER)
    expect(story()).toEqual(['reread', 'reread', 'The servers', 'The servers'])
    h.there.post(KEEPER, 3, 'The servers are up.')
    await vi.waitFor(() => expect(story()).toContain('=The servers are up.'), soon)
    const before = heard.length
    attached.focus('window-4', h.node, KEEPER)
    expect(heard.slice(before).filter(({ type }) => type === 'bots.reply')).toEqual([])
  })

  it('open here while its bot is taken away and given back is dropped, then whole again, with nothing asked by the window', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const states: string[] = []
    registry.chats.open(h.node, KEEPER, { state: (state) => void states.push(state) })
    await vi.waitFor(() => expect(states).toEqual(['live']), soon)
    h.there.access.hidden.add(KEEPER)
    h.there.accessChanged()
    await vi.waitFor(() => expect(h.rows(registry)).toEqual([[WRITER, false]]), soon)
    expect(states.at(-1)).toBe('refused')
    expect(h.texts(registry)).toEqual([])
    h.there.access.hidden.clear()
    h.there.accessChanged()
    await vi.waitFor(() => expect(states.at(-1)).toBe('live'), soon)
    expect(h.texts(registry)).toEqual(['message 1', 'message 2'])
  })

  it('refused while its computer still lists the bot loses nothing: the list alone says which bots there are', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    h.refusedChats.add(KEEPER)
    const states: string[] = []
    registry.chats.open(h.node, KEEPER, { state: (state) => void states.push(state) })
    await vi.waitFor(() => expect(states).toEqual(['refused']), soon)
    expect(h.rows(registry)).toEqual([[KEEPER, false], [WRITER, false]])
    expect(h.texts(registry)).toEqual(['message 1', 'message 2'])
    // Asked for again with the next list.
    h.refusedChats.clear()
    h.there.chip(WRITER, { icon: 'edit', text: 'Writing' })
    await vi.waitFor(() => expect(states.at(-1)).toBe('live'), soon)
  })

  it('open here while Bridge goes off and on again is followed again', async () => {
    const h = harness()
    const registry = h.open()
    await h.listed(registry)
    const states: string[] = []
    registry.chats.open(h.node, KEEPER, { state: (state) => void states.push(state) })
    await vi.waitFor(() => expect(states).toEqual(['live']), soon)
    h.bridge.on = false
    registry.reconcile()
    expect(states.at(-1)).toBe('offline')
    await vi.waitFor(() => expect(h.reading()).toEqual([]), soon)
    h.bridge.on = true
    registry.reconcile()
    await vi.waitFor(() => expect(states.at(-1)).toBe('live'), soon)
  })
})
