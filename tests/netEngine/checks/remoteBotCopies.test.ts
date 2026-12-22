/**
 * The bots of another computer on the viewing computer, over two real daemons paired through the engine: the viewer
 * lists the owner's bot under a qualified id, fills the copy of its chat while it is open (display-only notes never
 * written), keeps both while the owner is out of reach and catches up after, and loses both, on disk too, when the
 * owner takes the bot from its Devices or sets the viewer's bot level to Off. "Work on threads" stays off on the owner
 * throughout. The same rules with a scripted Bridge are `tests/net/bridge/routed/remoteBotRegistry.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { SqliteRemoteBots } from '../../../src/mms/bridge/routed/remoteBotStore'
import type { RemoteBotRegistry } from '../../../src/mms/bridge/routed/RemoteBotRegistry'
import { Fabric, type Computer } from './harness'

describe('bots of another computer on the viewing computer', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let viewerOnOwner: NodeId
  let ownerOnViewer: NodeId
  let keeper: string
  let writer: string
  const registry = (): RemoteBotRegistry => viewer.mms.bridge.remoteBots
  const listed = (): Array<[string, boolean]> => registry().rows().map((row) => [row.id, row.offline === true])
  /** What the viewer keeps on disk: what its next start would read. */
  const disk = () => {
    const store = new SqliteRemoteBots(registry().copyPath)
    try {
      return { feeds: store.feeds().map((entry) => JSON.parse(entry.snapshot).bots.map((bot: { id: string }) => bot.id)), chats: store.chats().map((chat) => [chat.bot, chat.messages]) }
    } finally {
      store.close()
    }
  }
  const say = (botId: string, text: string) => owner.mms.personalBots!.chat.post({ botId, author: 'bot', kind: 'text', text })
  const texts = (botId: string) => registry().chats.messages(ownerOnViewer, botId).map((message) => message.text)
  const live = (botId: string) =>
    vi.waitFor(() => expect(registry().chats.live(ownerOnViewer, botId)).toBe(true), { timeout: 30_000 })

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    viewerOnOwner = paired.callerOnOwner
    ownerOnViewer = paired.ownerOnCaller
    await fabric.settle()
    await fabric.connect(viewer, ownerOnViewer)
    // A real bot starts its first turn on the computer's own providers; what is tested here is what crosses the wire.
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const make = async (name: string, request: string) =>
      (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: request })).bot.id
    keeper = await make('Server keeper', 'copies-bot-1')
    writer = await make('Writer', 'copies-bot-2')
    for (const botId of [keeper, writer]) owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [viewerOnOwner] })
    await owner.dispatch('netEngine.workOnThreads', { enabled: false }, true)
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('lists the owner’s bots, copies an open chat without its display-only notes, and keeps both while the owner is away', async () => {
    await vi.waitFor(() => expect(listed().sort()).toEqual([[`${ownerOnViewer}:${keeper}`, false], [`${ownerOnViewer}:${writer}`, false]].sort()), { timeout: 30_000 })

    const notes: string[] = []
    registry().chats.open(ownerOnViewer, keeper, { delta: (type) => notes.push(type) })
    await live(keeper)
    say(keeper, 'The servers are up.')
    await vi.waitFor(() => expect(texts(keeper)).toContain('The servers are up.'), { timeout: 20_000 })
    const before = registry().chats.messages(ownerOnViewer, keeper)
    owner.mms.personalBots!.events.emit('activity', { botId: keeper, activationId: 'act_copies', chip: { kind: 'tool', label: 'Reading the logs' } })
    await vi.waitFor(() => expect(notes).toContain('bots.activity'), { timeout: 20_000 })
    expect(registry().chats.messages(ownerOnViewer, keeper)).toEqual(before)

    // The owner goes out of reach: the bots stay listed from the copy, marked offline, and the chat copy stays.
    await fabric.away(owner)
    await vi.waitFor(() => expect(listed().every(([, offline]) => offline)).toBe(true), { timeout: 30_000 })
    expect(listed()).toHaveLength(2)
    expect(disk().feeds.flat().sort()).toEqual([keeper, writer].sort())
    expect(disk().chats).toEqual([[keeper, before.length]])
    expect(registry().chats.messages(ownerOnViewer, keeper)).toEqual(before)
    say(keeper, 'One went down meanwhile.')

    // Back: listed live again, and the open chat has what was said meanwhile, once.
    await fabric.back(owner)
    await fabric.connect(viewer, ownerOnViewer)
    await vi.waitFor(() => expect(listed().every(([, offline]) => !offline)).toBe(true), { timeout: 30_000 })
    await vi.waitFor(() => expect(texts(keeper)).toEqual([...before.map((message) => message.text), 'One went down meanwhile.']), { timeout: 30_000 })
  }, 180_000)

  it('shows a reply being written when the owner went out of reach in the middle of it, and never its older text after the message', async () => {
    await live(keeper)
    const home = owner.mms.personalBots!.service.get(keeper).summary.homeThreadId!
    const write = (content: string) =>
      owner.mms.orchestrator.emit('thread-message-updated', { threadId: home, message: { id: 'm_reply_copies', role: 'assistant', content, hidden: false } } as never)
    const writing = () => registry().chats.writing(ownerOnViewer, keeper).map((reply) => reply.text)
    const heard: string[] = []
    const watcher = registry().chats.open(ownerOnViewer, keeper, {
      delta: (type, data) => type === 'bots.reply' && heard.push((data as { text?: string }).text ?? ''),
      message: (message) => heard.push(`message: ${message.text}`)
    })
    write('Restarting')
    await vi.waitFor(() => expect(writing()).toEqual(['Restarting']), { timeout: 20_000 })

    await fabric.away(owner)
    await vi.waitFor(() => expect(registry().chats.live(ownerOnViewer, keeper)).toBe(false), { timeout: 30_000 })
    write('Restarting the second server')
    await fabric.back(owner)
    await fabric.connect(viewer, ownerOnViewer)
    await vi.waitFor(() => expect(writing()).toEqual(['Restarting the second server']), { timeout: 30_000 })

    say(keeper, 'Both servers are up.')
    await vi.waitFor(() => expect(heard).toContain('message: Both servers are up.'), { timeout: 20_000 })
    expect(writing()).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(heard.at(-1)).toBe('message: Both servers are up.')
    watcher.close()
  }, 180_000)

  it('loses a bot the owner takes from its Devices: row and chat copy, on disk too', async () => {
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, writer)).toBeDefined(), { timeout: 30_000 })
    registry().chats.open(ownerOnViewer, writer)
    await live(writer)
    say(writer, 'A draft is ready.')
    await vi.waitFor(() => expect(disk().chats.map(([bot]) => bot)).toContain(writer), { timeout: 20_000 })

    owner.mms.botDeviceAccess.set(writer, { mode: 'chosen', nodes: [] })
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, writer)).toBeUndefined(), { timeout: 30_000 })
    expect(registry().chats.messages(ownerOnViewer, writer)).toEqual([])
    expect(disk().feeds.flat()).toEqual([keeper])
    expect(disk().chats.map(([bot]) => bot)).toEqual([keeper])
  }, 120_000)

  it('loses every bot of the owner when its bot level for the viewer goes to Off, rows and chat copies, and has them back at once after', async () => {
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)?.offline).toBeUndefined(), { timeout: 30_000 })
    expect(disk().chats.map(([bot]) => bot)).toEqual([keeper])

    await owner.dispatch('bridge.policy', { node: viewerOnOwner, bots: 'off' }, true)
    await vi.waitFor(() => expect(registry().rows()).toEqual([]), { timeout: 30_000 })
    expect(registry().chats.messages(ownerOnViewer, keeper)).toEqual([])
    expect(disk()).toEqual({ feeds: [], chats: [] })

    // Back to Use: the owner says so, and the bots are listed again without waiting for the next time they are asked for.
    await owner.dispatch('bridge.policy', { node: viewerOnOwner, bots: 'use' }, true)
    await vi.waitFor(() => expect(registry().rows().map((row) => row.botId)).toEqual([keeper]), { timeout: 5_000 })
  }, 120_000)
})

describe('bots of a computer whose pairing no longer accepts the viewing computer', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let viewerOnOwner: NodeId
  let ownerOnViewer: NodeId
  let keeper: string
  const registry = (): RemoteBotRegistry => viewer.mms.bridge.remoteBots

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    viewerOnOwner = paired.callerOnOwner
    ownerOnViewer = paired.ownerOnCaller
    await fabric.settle()
    await fabric.connect(viewer, ownerOnViewer)
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    keeper = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Server keeper', description: 'keeper', clientRequestId: 'removed-bot-1' })).bot.id
    owner.mms.botDeviceAccess.set(keeper, { mode: 'chosen', nodes: [viewerOnOwner] })
    await owner.dispatch('netEngine.workOnThreads', { enabled: false }, true)
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('loses them when the owner removes the pairing: not kept as offline', async () => {
    await vi.waitFor(() => expect(registry().rows().map((row) => [row.botId, row.offline])).toEqual([[keeper, undefined]]), { timeout: 30_000 })
    registry().chats.open(ownerOnViewer, keeper)
    const store = () => new SqliteRemoteBots(registry().copyPath)
    const chats = () => {
      const opened = store()
      try {
        return opened.chats().map((chat) => chat.bot)
      } finally {
        opened.close()
      }
    }
    await vi.waitFor(() => expect(chats()).toEqual([keeper]), { timeout: 20_000 })

    // The owner removes the pairing; the viewer still lists it, and learns at its next dial that it is not accepted.
    await owner.mms.netEngine.pairing().remove(viewerOnOwner)
    void viewer.mms.netEngine.dial(ownerOnViewer).catch(() => undefined)
    await vi.waitFor(() => expect(registry().rows()).toEqual([]), { timeout: 60_000 })
    const opened = store()
    try {
      expect({ feeds: opened.feeds(), chats: opened.chats() }).toEqual({ feeds: [], chats: [] })
    } finally {
      opened.close()
    }
  }, 180_000)
})
