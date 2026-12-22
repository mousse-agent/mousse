/**
 * The bots of a computer as another device reads them live, over engine pairings, with "Work on threads" off there all
 * along: a paired device reads the bots feed and a bot's chat, and loses a chat, or both, the moment it may no longer
 * read them, however that came about.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import type { LiveViews } from '../../../src/mms/bridge/live/LiveViews'
import { watchView, type WatchedView } from '../watchedView'
import { Fabric, type Computer } from './harness'

describe('bots read live over an engine pairing', () => {
  const fabric = new Fabric()
  let owner: Computer
  /** One device per way of losing the bots that it does not come back from. */
  const callers: Record<'devices' | 'blocked' | 'removed', { computer: Computer; onOwner: NodeId; ownerOn: NodeId }> = {} as never
  let keeper: string
  let writer: string

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    for (const name of ['devices', 'blocked', 'removed'] as const) {
      const computer = await fabric.computer(name)
      const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, computer)
      callers[name] = { computer, onOwner: callerOnOwner, ownerOn: ownerOnCaller }
    }
    await fabric.settle()
    for (const { computer, ownerOn } of Object.values(callers)) await fabric.connect(computer, ownerOn)
    // A real bot starts its first turn on the computer's own providers; what is tested here is what crosses the wire.
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const make = async (name: string) =>
      (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `views-${name}` })).bot.id
    keeper = await make('Keeper')
    writer = await make('Writer')
    for (const botId of [keeper, writer]) share(botId)
    await owner.dispatch('netEngine.workOnThreads', { enabled: false }, true)
    expect((await owner.dispatch('netEngine.status', {}, true)).workOnThreads).toBe(false)
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  const share = (botId: string) =>
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: Object.values(callers).map((caller) => caller.onOwner) })
  const watch = (caller: { computer: Computer; ownerOn: NodeId }, botId?: string) =>
    watchView(caller.computer.mms.netEngine.client(caller.ownerOn), botId ? { kind: 'bot', botId } : { kind: 'bots' })
  const both = async (caller: { computer: Computer; ownerOn: NodeId }) => {
    const views = { feed: watch(caller), chat: watch(caller, keeper) }
    await vi.waitFor(() => expect([views.feed.full, views.chat.full].every(Boolean)).toBe(true), { timeout: 20_000 })
    return views
  }
  /** What the owner's computer still sends a device. */
  const reads = (node: NodeId) => (owner.mms.bridge as unknown as { views: LiveViews }).views.readBy(node)
  /** The bots the feed shows now: the whole state, or the last change of it. */
  const listed = (feed: WatchedView): string[] => ((feed.changes.at(-1)?.data as any) ?? feed.full).bots.map((bot: { id: string }) => bot.id)

  it('reads the bots and a chat with thread sharing off, and what happens in it', async () => {
    const { feed, chat } = await both(callers.devices)
    expect(feed.full.bots).toMatchObject([{ id: keeper, name: 'Keeper', readSeq: expect.any(Number), telling: { attention: [] } }, { id: writer }])
    expect(chat.full).toMatchObject({ bot: { id: keeper }, page: { messages: expect.any(Array) }, replies: [] })
    const chip = { kind: 'tool', label: 'Reading the logs' }
    owner.mms.personalBots!.events.emit('activity', { botId: keeper, activationId: 'act_engine', chip })
    await vi.waitFor(() => expect(chat.changes).toContainEqual({ type: 'bots.activity', data: { botId: keeper, activationId: 'act_engine', chip } }), { timeout: 20_000 })
    feed.close()
    chat.close()
    await vi.waitFor(() => expect(reads(callers.devices.onOwner)).not.toContainEqual({ kind: 'bot', botId: keeper }), { timeout: 20_000 })
  }, 60_000)

  it.each([
    ['is left out of its Devices', () => owner.mms.botDeviceAccess.set(keeper, { mode: 'chosen', nodes: [callers.blocked.onOwner] })],
    ['the bot is kept to its computer', () => owner.mms.botDeviceAccess.set(keeper, { mode: 'this_computer' })]
  ])('loses a bot’s chat at once when it %s, and the feed drops that bot alone', async (_name, lose) => {
    share(keeper)
    const { feed, chat } = await both(callers.devices)
    const other = watch(callers.devices, writer)
    await vi.waitFor(() => expect(other.full).toBeDefined(), { timeout: 20_000 })
    lose()
    // As a bot that is not there: which bots exist is not told.
    await vi.waitFor(() => expect(chat.error?.code).toBe('stream_unknown'), { timeout: 20_000 })
    await vi.waitFor(() => expect(listed(feed)).toEqual([writer]), { timeout: 20_000 })
    expect([feed.error, other.error]).toEqual([undefined, undefined])
    const again = watch(callers.devices, keeper)
    await vi.waitFor(() => expect(again.error?.code).toBe('stream_unknown'), { timeout: 20_000 })
    // Given back: the whole chat may be read again, and the feed names it.
    share(keeper)
    await vi.waitFor(() => expect(listed(feed)).toEqual([keeper, writer]), { timeout: 20_000 })
    const back = watch(callers.devices, keeper)
    await vi.waitFor(() => expect(back.full?.bot.id).toBe(keeper), { timeout: 20_000 })
    for (const view of [feed, other, back]) view.close()
  }, 60_000)

  it('loses both at once when its bot level goes to Off', async () => {
    const { feed, chat } = await both(callers.devices)
    await owner.dispatch('bridge.policy', { node: callers.devices.onOwner, bots: 'off' }, true)
    await vi.waitFor(() => expect([feed.error?.code, chat.error?.code]).toEqual(['forbidden', 'forbidden']), { timeout: 20_000 })
  }, 60_000)

  it('loses both at once when it is blocked, and may not read them again, though it may still connect', async () => {
    const { computer, onOwner, ownerOn } = callers.blocked
    const { feed, chat } = await both(callers.blocked)
    await owner.dispatch('bridge.policy', { node: onOwner, blocked: true }, true)
    await vi.waitFor(() => expect([feed.error, chat.error].every(Boolean)).toBe(true), { timeout: 20_000 })
    await fabric.connect(computer, ownerOn)
    for (const view of [watch(callers.blocked), watch(callers.blocked, keeper)])
      await vi.waitFor(() => expect(view.error?.code).toBe('forbidden'), { timeout: 20_000 })
  }, 60_000)

  it('loses the chat of a deleted bot, then everything once unpaired', async () => {
    const { feed, chat } = await both(callers.removed)
    const deleted = watch(callers.removed, writer)
    await vi.waitFor(() => expect(deleted.full).toBeDefined(), { timeout: 20_000 })
    await owner.mms.personalBots!.service.delete(writer)
    await vi.waitFor(() => expect(deleted.error?.code).toBe('stream_unknown'), { timeout: 20_000 })
    await vi.waitFor(() => expect(listed(feed)).toEqual([keeper]), { timeout: 20_000 })
    expect([feed.error, chat.error]).toEqual([undefined, undefined])
    await owner.dispatch('netEngine.remove', { node: callers.removed.onOwner }, true)
    await vi.waitFor(() => expect([feed.error, chat.error].every(Boolean)).toBe(true), { timeout: 20_000 })
    expect(reads(callers.removed.onOwner)).toEqual([])
  }, 60_000)
})
