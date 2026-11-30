/**
 * An offered message (issue #2490) over a one-way pairing, on two real daemons paired through the engine: the PC uses
 * the Mac, and the Mac has no grant at the PC. The owner writes from a PC window to a Mac bot, which offers a message
 * for a PC bot; the PC reads the offer on the chat stream it opened and a person at a PC window sends it, kept on the PC.
 *
 * - the Mac never calls the PC: every bot call crosses from the PC
 * - delivered once, across the chat stream closing and opening again and the PC's networking restarting; a repeat after
 *   that, even with the Mac away, is the same message, answered on the PC
 * - nothing is kept without a person at a window: the command line is refused
 * - a forged offer id and a Send of the same offer to another bot are refused
 * - a PC that takes no offers (as an older one) has its Mac bot refuse to offer, with no other way to send
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { dispatchMethod } from '../../../src/mms/protocol/handlers'
import type { BotStore } from '../../../src/mms/bots/store/BotStore'
import type { BotRouter } from '../../../src/mms/bridge/routed/BotRouter'
import type { RoutedClient } from '../../../src/mms/bridge/routed/RoutedClient'
import type { BotChatMessage } from '../../../src/shared/bots/personal/chat'
import { OFFERED_ROW_PREFIX, type BotOfferCard } from '../../../src/shared/bots/personal/offers'
import { qualifyId } from '../../../src/shared/threadRef'
import { Fabric, approveAll, codeOf, eventually, rowFor, type Computer } from './harness'

const ALL_FEATURES = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']

describe('an offered message over a one-way pairing', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = [...ALL_FEATURES]
  let made = 0
  let mac: Computer
  let pc: Computer
  let macOnPc: NodeId
  let pcOnMac: NodeId
  let loki: string
  let alpha: string
  let beta: string
  let q: string

  /** A computer with a LAN address of its own, as a 1.1 or later helper needs to be dialled. */
  const computer = (name: string): Promise<Computer> => {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.71.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }
  const macStore = (): BotStore => (mac.mms.personalBots as unknown as { store: BotStore }).store
  const pcRouter = (): BotRouter => pc.mms.bridge.botRouter
  /** The bot calls the Mac sent the PC: none, ever, as nothing at the PC lets the Mac in. */
  const botCalls = (from: Computer): number =>
    fabric.crossed.filter((row) => row.from === from.endpoint && row.label === 'mousse.botrpc' && row.header.t === 'call').length
  const macCalledPc = (): number => botCalls(mac)
  const refused = async (call: Promise<unknown>): Promise<string | undefined> => {
    try {
      await call
    } catch (error) {
      const code = (error as { code?: unknown }).code
      return typeof code === 'string' ? code : codeOf(error)
    }
    throw new Error('The call was not refused.')
  }
  const fromCli = (method: string, params: unknown) =>
    dispatchMethod(
      { mms: pc.mms, connection: { id: 'cli-1', clientType: 'cli', capabilities: new Set(), binding: { profileId: pc.mms.profileId, epoch: 1 } }, globalSequence: () => 0 },
      method,
      params
    )
  /** The owner writes to Loki from a PC window; the Mac's chat turn it queued, set running as a provider would. */
  const ownerWrites = async (text: string, id: string) => {
    // The turn before has ended, so this message starts a turn of its own rather than joining that one.
    macStore().run("UPDATE bot_activations SET status = 'done', ended_at = ? WHERE bot_id = ? AND status = 'running'", new Date().toISOString(), loki)
    await pc.dispatch('bots.chat.send', { botId: q, text, clientRequestId: id })
    let activation: ReturnType<BotStore['laneActivations']>[number] | undefined
    await eventually(() => {
      activation = macStore().laneActivations(loki, 'chat', ['queued']).find((row) => row.idempotencyKey === `chat:${id}`)
      if (!activation) throw new Error('not queued yet')
    })
    macStore().run("UPDATE bot_activations SET status = 'running' WHERE id = ?", activation!.id)
    return activation!
  }
  /** The PC's copy of Loki's chat, as the stream it opened carried it. */
  const copied = (): BotChatMessage[] => pc.mms.bridge.remoteBots.chats.messages(macOnPc, loki) as unknown as BotChatMessage[]
  const offerIn = (row: BotChatMessage) => row.cards!.find((card) => card.type === 'offer') as BotOfferCard
  const keptOnPc = (botId: string) => pc.mms.personalBots!.service.chatList(botId, { limit: 100 }).messages.filter((row) => row.id.startsWith(OFFERED_ROW_PREFIX))

  beforeAll(async () => {
    mac = await computer('offer-mac')
    pc = await computer('offer-pc')
    // The PC uses the Mac; "Also let" is unticked, so the Mac gets no grant at the PC and no pairback is sent.
    const invite = await mac.dispatch('netEngine.invite', {}, true)
    const stop = approveAll(mac)
    try {
      macOnPc = ((await pc.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)) as { node: NodeId }).node
    } finally {
      stop()
    }
    await fabric.connect(pc, macOnPc)
    await eventually(() => {
      if (!rowFor(mac, pc)) throw new Error('no row yet')
    })
    pcOnMac = rowFor(mac, pc)!.localId
    // A real bot starts its turns on the computer's own providers; what is tested here is what crosses the wire.
    for (const c of [mac, pc]) {
      vi.spyOn(c.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
      vi.spyOn(c.mms.personalBots!, 'startQueuedChat').mockResolvedValue(undefined as never)
    }
    const make = async (c: Computer, name: string) =>
      (await c.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `offer-${name}` })).bot.id
    loki = await make(mac, 'Loki')
    alpha = await make(pc, 'Alpha')
    beta = await make(pc, 'Beta')
    // Loki lets the PC reach it; Alpha stays this computer's alone (no other device reaches it).
    mac.mms.botDeviceAccess.set(loki, { mode: 'chosen', nodes: [pcOnMac] })
    q = qualifyId(macOnPc, loki)
    await vi.waitFor(() => expect(pc.mms.bridge.remoteBots.row(macOnPc, loki)?.offline).toBeUndefined(), { timeout: 60_000 })
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('is offered by the Mac bot, read by the PC on its own stream, and kept once on the PC by a person', async () => {
    const turn = await ownerWrites('If the build breaks, tell Alpha.', 'one-way-1')
    // The PC's router said with the owner's message that the PC takes offers; the Mac kept it on that turn.
    expect(turn.trigger).toMatchObject({ kind: 'manual', owner: { node: pcOnMac, offers: 1 } })
    const offered = mac.mms.personalBots!.tools.bots!.offer!(loki, turn.id, { message: 'Build 412 fails on the login page.', to: 'Alpha', requestKey: 'k1' })
    expect(offered).toMatchObject({ offerId: expect.any(String) })

    // A PC window shows Loki's chat: its stream carries the offer, the PC's own.
    await pc.dispatch('bots.focus', { botId: q, focused: true })
    let row!: BotChatMessage
    await vi.waitFor(() => {
      row = copied().find((message) => message.id === `bm_offer_${offered.offerId}`)!
      expect(offerIn(row)).toMatchObject({ forYou: true, message: 'Build 412 fails on the login page.' })
    }, { timeout: 30_000 })
    expect(offerIn(row)).not.toHaveProperty('node')
    const params = { botId: q, messageId: row.id, seq: row.seq, offerId: offered.offerId, message: 'Build 412 fails on the login page.', to: alpha }

    // Nothing without a person at a window; a forged id is no offer.
    expect(await refused(fromCli('bots.remote.offerSend', params))).toBe('forbidden')
    expect(await refused(pc.dispatch('bots.remote.offerSend', { ...params, offerId: '00000000-0000-4000-8000-0000000000aa' }))).toBe('offer_unknown')
    expect(keptOnPc(alpha)).toEqual([])

    expect(await pc.dispatch('bots.remote.offerSend', params)).toMatchObject({ state: 'delivered', delivered: { to: { botId: alpha, name: 'Alpha' } } })
    expect(keptOnPc(alpha)).toHaveLength(1)
    expect(await refused(pc.dispatch('bots.remote.offerSend', { ...params, to: beta }))).toBe('offer_sent')

    // The stream closes and opens again, and the PC's networking restarts: the same Send is the same message.
    await pc.dispatch('bots.focus', { botId: q, focused: false })
    await fabric.restartEngine(pc)
    await fabric.connect(pc, macOnPc)
    await pc.dispatch('bots.focus', { botId: q, focused: true })
    expect(await pc.dispatch('bots.remote.offerSend', params)).toMatchObject({ state: 'delivered', replayed: true })
    // With the Mac away it is still answered, from the PC alone.
    await fabric.away(mac)
    expect(await pc.dispatch('bots.remote.offerSend', params)).toMatchObject({ state: 'delivered', replayed: true })
    await fabric.back(mac)
    await fabric.connect(pc, macOnPc)
    expect(keptOnPc(alpha)).toHaveLength(1)
    expect(botCalls(pc)).toBeGreaterThan(0)
    expect(macCalledPc()).toBe(0)
  }, 240_000)

  it('a PC that takes no offers has the Mac bot refuse to offer, with no wider way to send', async () => {
    await vi.waitFor(() => expect(pc.mms.bridge.remoteBots.row(macOnPc, loki)?.offline).toBeUndefined(), { timeout: 60_000 })
    // As an older PC: its router never says it takes offers.
    const client = (pcRouter() as unknown as { options: { client: RoutedClient } }).options.client
    const versions = vi.spyOn(client, 'botVersions').mockResolvedValue({ 'bots.chat.send': 2 })
    try {
      const turn = await ownerWrites('Tell Alpha too.', 'one-way-old')
      expect((turn.trigger as { owner?: { offers?: unknown } }).owner?.offers).toBeUndefined()
      expect(() => mac.mms.personalBots!.tools.bots!.offer!(loki, turn.id, { message: 'Hi', requestKey: 'k2' })).toThrow(expect.objectContaining({ code: 'offer_unsupported' }))
    } finally {
      versions.mockRestore()
    }
    expect(macCalledPc()).toBe(0)
  }, 120_000)
})
