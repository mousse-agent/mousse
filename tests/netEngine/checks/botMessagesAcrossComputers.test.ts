/**
 * Bots on two of the owner's computers see and message each other, over two real daemons paired through the engine:
 * each computer's bot tools (`bot_list`'s seam) list the other computer's bot that lets it reach it, with that
 * computer's name, and a message goes over the real wire to the other computer's gate and engine, where it shows in the
 * bot's chat and in the context of the next turn. Both ways. Where access forbids it, the bot is told why. The rules themselves, over two
 * engines and a scripted link, are `tests/bots/botMessagesElsewhere.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { botMessageFrom } from '../../../src/shared/bots/personal/botMessages'
import { qualifyId } from '../../../src/shared/threadRef'
import { Fabric, type Computer } from './harness'

describe('bots on two computers', () => {
  const fabric = new Fabric()
  let pc: Computer
  let laptop: Computer
  let laptopOnPc: NodeId
  let pcOnLaptop: NodeId
  let alpha: string
  let loki: string
  const rows = (c: Computer, botId: string) => c.mms.personalBots!.service.chatList(botId).messages.filter((message) => message.id.startsWith('bm_botmsg_'))
  const recentChat = (c: Computer, botId: string) => c.mms.personalBots!['host'].context!.chatPreamble({ botId, activationId: 'next-owner-turn' })
  const message = (from: string, text: string, n: number) => ({
    from: { botId: from, name: from === loki ? 'Loki' : 'Alpha', chain: 1 },
    message: text,
    messageId: `00000000-0000-4000-8000-00000000000${n}`
  })

  beforeAll(async () => {
    pc = await fabric.computer('pc')
    laptop = await fabric.computer('laptop')
    const paired = await fabric.pair(pc, laptop)
    laptopOnPc = paired.callerOnOwner
    pcOnLaptop = paired.ownerOnCaller
    await fabric.settle()
    await fabric.connect(laptop, pcOnLaptop)
    await fabric.connect(pc, laptopOnPc)
    // A real bot starts its turns on the computer's own providers; what is tested here is what crosses the wire.
    for (const c of [pc, laptop]) vi.spyOn(c.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const make = async (c: Computer, name: string, description: string) =>
      (await c.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description, clientRequestId: `across-${name}` })).bot.id
    alpha = await make(pc, 'Alpha', 'Keep track of bugs.')
    loki = await make(laptop, 'Loki', 'Watch the laptop builds.')
    pc.mms.botDeviceAccess.set(alpha, { mode: 'chosen', nodes: [laptopOnPc] })
    laptop.mms.botDeviceAccess.set(loki, { mode: 'chosen', nodes: [pcOnLaptop] })
    await pc.dispatch('netEngine.workOnThreads', { enabled: false }, true)
    await laptop.dispatch('netEngine.workOnThreads', { enabled: false }, true)
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('each computer\'s bots list the other\'s bot, and a message goes each way, shown as the sender\'s', async () => {
    await vi.waitFor(() => expect(laptop.mms.personalBots!.tools.bots!.list(loki, 'local')).toEqual([expect.objectContaining({ botId: qualifyId(pcOnLaptop, alpha), name: 'Alpha', does: 'Keep track of bugs.', computer: expect.any(String) })]), { timeout: 30_000 })
    await vi.waitFor(() => expect(pc.mms.personalBots!.tools.bots!.list(alpha, 'local')).toEqual([expect.objectContaining({ botId: qualifyId(laptopOnPc, loki), name: 'Loki', computer: expect.any(String) })]), { timeout: 30_000 })
    expect(laptop.mms.personalBots!.tools.bots!.elsewhere!('local')).toEqual([])

    // Loki on the laptop tells Alpha on the PC; the PC's gate and engine take it.
    expect(await laptop.mms.otherComputersBots!('local').send(pcOnLaptop, alpha, message(loki, 'The laptop build fails.', 1))).toEqual({})
    expect(rows(pc, alpha).map((row) => botMessageFrom(row))).toEqual([{ botId: qualifyId(laptopOnPc, loki), name: 'Loki', message: 'The laptop build fails.' }])
    // A retry under the same id is the same message: the request ledger there answers it with the first result.
    await laptop.mms.otherComputersBots!('local').send(pcOnLaptop, alpha, message(loki, 'The laptop build fails.', 1))
    expect(rows(pc, alpha)).toHaveLength(1)
    expect(await recentChat(pc, alpha)).toContain('<quoted from="bot Loki">\nThe laptop build fails.\n</quoted>')

    // And back: Alpha on the PC answers Loki on the laptop.
    await pc.mms.otherComputersBots!('local').send(laptopOnPc, loki, message(alpha, 'Logged it as bug 12.', 2))
    expect(rows(laptop, loki).map((row) => botMessageFrom(row))).toEqual([{ botId: qualifyId(pcOnLaptop, alpha), name: 'Alpha', message: 'Logged it as bug 12.' }])
    expect(await recentChat(laptop, loki)).toContain('<quoted from="bot Alpha">\nLogged it as bug 12.\n</quoted>')
  }, 180_000)

  it('where access forbids it, the bot is told why: a bot no longer shared, then the computer blocked', async () => {
    // The PC takes Alpha from the laptop's reach while the laptop still lists it: the PC decides.
    pc.mms.botDeviceAccess.set(alpha, { mode: 'chosen', nodes: [] })
    await expect(laptop.mms.otherComputersBots!('local').send(pcOnLaptop, alpha, message(loki, 'Still failing.', 3))).rejects.toMatchObject({ code: 'bot_not_shared' })
    await vi.waitFor(() => expect(laptop.mms.personalBots!.tools.bots!.elsewhere!('local')).toEqual([{ computer: expect.any(String), status: 'none_shared', note: expect.stringContaining('shared with this computer') }]), { timeout: 30_000 })

    pc.mms.botDeviceAccess.set(alpha, { mode: 'chosen', nodes: [laptopOnPc] })
    await pc.dispatch('bridge.policy', { node: laptopOnPc, blocked: true }, true)
    await vi.waitFor(() => expect(laptop.mms.personalBots!.tools.bots!.elsewhere!('local')).toEqual([{ computer: expect.any(String), status: 'no_access', note: expect.stringContaining("doesn't let this computer reach its bots") }]), { timeout: 30_000 })
    expect(laptop.mms.personalBots!.tools.bots!.list(loki, 'local')).toEqual([])
    expect(rows(pc, alpha)).toHaveLength(1)
  }, 180_000)
})
