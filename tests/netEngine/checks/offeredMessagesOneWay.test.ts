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
  const ownerWrites = async (text: string, id: string, local = false) => {
    // The turn before has ended, so this message starts a turn of its own rather than joining that one.
    macStore().run("UPDATE bot_activations SET status = 'done', ended_at = ? WHERE bot_id = ? AND status = 'running'", new Date().toISOString(), loki)
    await pc.dispatch('bots.chat.send', { botId: q, text, clientRequestId: id }, local)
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
    const invite = await mac.dispatch('netEngine.invite', { way: 'lan' }, true)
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
    // The PC's router said with the owner's message that the PC takes offers and reports them; the Mac kept it on that
    // turn. No grant: no run token.
    expect(turn.trigger).toMatchObject({ kind: 'manual', owner: { node: pcOnMac, offers: 2 } })
    expect((turn.trigger as { owner?: { run?: unknown } }).owner?.run).toBeUndefined()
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

  describe('with "Allow for this chat" (stage 2)', () => {
    /** The PC's window-1, or with `local` its second window, as the harness's `dispatch` names them. */
    const grantOpen = (local = false) => pc.dispatch('bots.remote.grantOpen', { botId: q, recipients: [alpha] }, local) as Promise<{ grant: Record<string, unknown> }>
    const grantState = async (local = false) => ((await pc.dispatch('bots.remote.grantState', { botId: q }, local)) as { grant: Record<string, unknown> }).grant
    /** The PC's window-1 shows Loki's chat, with its stream open, then allows it for Alpha. */
    const allow = async () => {
      await vi.waitFor(() => expect(pc.mms.bridge.remoteBots.row(macOnPc, loki)?.offline).toBeUndefined(), { timeout: 60_000 })
      await pc.dispatch('bots.focus', { botId: q, focused: true })
      await vi.waitFor(() => expect(pc.mms.bridge.botRouter.attached.state().find((chat) => chat.botId === loki)?.open).toBe(true), { timeout: 30_000 })
      return grantOpen()
    }
    const runOf = (turn: { trigger: unknown }) => (turn.trigger as { owner?: { run?: string } }).owner?.run
    const offer = (turnId: string, message: string, to: string) => mac.mms.personalBots!.tools.bots!.offer!(loki, turnId, { message, to, requestKey: `k-${Math.random()}` })
    const onMac = (offerId: string) => mac.mms.personalBots!.service.chatList(loki, { limit: 200 }).messages.find((row) => row.id === `bm_offer_${offerId}`)!.cards!.find((card) => card.type === 'offer') as BotOfferCard
    const ended = async (...reasons: string[]) => vi.waitFor(async () => expect(await grantState()).toMatchObject({ active: false, ended: expect.toBeOneOf(reasons) }), { timeout: 60_000 })

    it('sends a granted bot\'s offer with no Send, once, and the Mac hears it went; a second window sees it and does nothing else', async () => {
      expect((await allow()).grant).toMatchObject({ active: true, mine: true, recipients: [{ botId: alpha, name: 'Alpha' }] })
      const before = keptOnPc(alpha).length
      const turn = await ownerWrites('If the build breaks, tell Alpha.', 'grant-1')
      expect(runOf(turn)).toEqual(expect.any(String))
      const { offerId } = offer(turn.id, 'Build 413 fails too.', 'Alpha')
      await vi.waitFor(() => expect(keptOnPc(alpha)).toHaveLength(before + 1), { timeout: 30_000 })
      await vi.waitFor(() => expect(onMac(offerId)).toMatchObject({ state: 'delivered', sentTo: 'Alpha' }), { timeout: 30_000 })
      // The stream brings the offer in again, with its outcome: still once.
      await vi.waitFor(() => expect(offerIn(copied().find((row) => row.id === `bm_offer_${offerId}`)!).state).toBe('delivered'), { timeout: 30_000 })
      expect(keptOnPc(alpha)).toHaveLength(before + 1)

      // The second window: it sees the grant, can't end it or take it, and its messages carry no token.
      expect(await grantState(true)).toMatchObject({ active: true, recipients: [{ botId: alpha, name: 'Alpha' }] })
      expect(await grantState(true)).not.toHaveProperty('mine')
      expect(codeOf(await pc.dispatch('bots.remote.grantEnd', { botId: q }, true).catch((error: unknown) => error))).toBe('grant_elsewhere')
      const second = await ownerWrites('From the other window.', 'grant-w2', true)
      expect(runOf(second)).toBeUndefined()
      expect(runOf(await ownerWrites('From the first window again.', 'grant-w1-again'))).toEqual(expect.any(String))

      // End access, from the window that allowed it.
      expect(((await pc.dispatch('bots.remote.grantEnd', { botId: q })) as { grant: unknown }).grant).toMatchObject({ active: false, ended: 'ended' })
      expect(macCalledPc()).toBe(0)
    }, 240_000)

    it('a forged token, an older Mac and a lost report: never sent on its own, refused, told again', async () => {
      await allow()
      // A turn whose token the PC never issued: expired, and the Mac hears so.
      const turn = await ownerWrites('Tell Alpha.', 'grant-forged')
      const trigger = { ...(turn.trigger as object), owner: { ...(turn.trigger as { owner: object }).owner, run: '6f1d2a8e-4b0c-4c3e-9a1b-7d2e5f3a9c11' } }
      macStore().run('UPDATE bot_activations SET trigger_json = ? WHERE id = ?', JSON.stringify(trigger), turn.id)
      const before = keptOnPc(alpha).length
      const forged = offer(turn.id, 'Forged token.', 'Alpha')
      await vi.waitFor(() => expect(onMac(forged.offerId).state).toBe('expired'), { timeout: 30_000 })
      expect(keptOnPc(alpha)).toHaveLength(before)

      // A report the Mac lost: told again when the offer next comes in (the chat's stream opens again).
      const turn2 = await ownerWrites('Tell Alpha again.', 'grant-lost')
      const lost = vi.spyOn(mac.mms.personalBots!.service, 'offerOutcome').mockImplementationOnce(() => { throw Object.assign(new Error('lost'), { code: 'internal' }) })
      const kept = offer(turn2.id, 'Report lost once.', 'Alpha')
      await vi.waitFor(() => expect(keptOnPc(alpha)).toHaveLength(before + 1), { timeout: 30_000 })
      await vi.waitFor(() => expect(lost).toHaveBeenCalled(), { timeout: 30_000 })
      expect(onMac(kept.offerId).state).toBe('queued')
      lost.mockRestore()
      await pc.dispatch('bots.focus', { botId: q, focused: false })
      await pc.dispatch('bots.focus', { botId: q, focused: true })
      await vi.waitFor(() => expect(onMac(kept.offerId)).toMatchObject({ state: 'delivered', sentTo: 'Alpha' }), { timeout: 30_000 })
      // Leaving the chat ended that grant.
      await ended('left')

      // A Mac from before grants: refused, and no wider way.
      const client = (pcRouter() as unknown as { options: { client: RoutedClient } }).options.client
      const versions = vi.spyOn(client, 'botVersions').mockResolvedValue({ 'bots.chat.send': 3 })
      try {
        expect(codeOf(await grantOpen().catch((error: unknown) => error))).toBe('grant_unsupported')
        expect(await grantState()).toMatchObject({ active: false, unsupported: true })
      } finally {
        versions.mockRestore()
      }
      expect(macCalledPc()).toBe(0)
    }, 240_000)

    it.each([
      ['private', 'Make private of Alpha', async () => { await pc.dispatch('bots.devices.offers', { botId: alpha, open: false }) }, async () => { await pc.dispatch('bots.devices.offers', { botId: alpha, open: true }) }],
      ['blocked', 'blocking the Mac', async () => { await pc.dispatch('bridge.policy', { node: macOnPc, blocked: true }, true) }, async () => { await pc.dispatch('bridge.policy', { node: macOnPc, blocked: false }, true); await fabric.connect(pc, macOnPc) }],
      ['removed', 'the Mac leaving the PC out of Loki\'s Devices', async () => { mac.mms.botDeviceAccess.set(loki, { mode: 'this_computer' }); mac.mms.personalBots!.reachChanged?.(loki) }, async () => { mac.mms.botDeviceAccess.set(loki, { mode: 'chosen', nodes: [pcOnMac] }); mac.mms.personalBots!.reachChanged?.(loki) }],
      ['offline', 'the PC\'s networking restarting', async () => { await fabric.restartEngine(pc) }, async () => { await fabric.connect(pc, macOnPc) }],
      ['offline', 'the Mac going away', async () => { await fabric.away(mac) }, async () => { await fabric.back(mac); await fabric.connect(pc, macOnPc) }]
    ] as const)('ends on %s (%s); what it left unsent is expired; nothing reopens it', async (reason, _what, endIt, undo) => {
      await allow()
      const turn = await ownerWrites('Tell Beta.', `grant-end-${reason}-${Math.random()}`)
      // An offer under the grant that waits for a Send: Beta is not in it.
      const waiting = offer(turn.id, 'For Beta.', 'Beta')
      try {
        await endIt()
        // A bot taken away: its list or its chat may say so first. A chat refused after a change of the connection is
        // asked for once more, which ends the grant as a drop does. The word shows only until the list has come: the
        // window then closes that chat.
        if (reason === 'removed') await ended('removed', 'offline')
        else await ended(reason)
      } finally {
        await undo()
      }
      // The next message from the window carries no token, and the waiting offer is expired.
      await vi.waitFor(() => expect(pc.mms.bridge.remoteBots.row(macOnPc, loki)?.offline).toBeUndefined(), { timeout: 60_000 })
      const next = await ownerWrites('Again.', `grant-after-${reason}-${Math.random()}`)
      expect(runOf(next)).toBeUndefined()
      await pc.dispatch('bots.focus', { botId: q, focused: true })
      await vi.waitFor(() => expect(onMac(waiting.offerId).state).toBe('expired'), { timeout: 60_000 })
      expect(macCalledPc()).toBe(0)
    }, 240_000)
  })
})
