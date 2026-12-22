/**
 * A bot on every device, and one device's bots set as one list (`docs/bots.md`, Which devices reach a bot), between
 * real profile services paired over the fake network: every "may it" here is a call the other device makes.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { EngineClient } from '../../src/mms/netEngine/session/client'
import { newId, type NodeId } from '../../src/shared/net'
import type { BotDeviceAccess, BotDevicesView, BotsForDeviceView } from '../../src/shared/bots/personal/deviceAccess'
import { Fabric, approveAll, eventually, rowFor, type Computer } from './checks/harness'

let made = 0

describe('a bot on every device', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']
  afterAll(() => fabric.close(), 60_000)

  function computer(name: string): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.63.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }

  /** An owner whose bots start no turn, with a bot for each choice. */
  async function ownerWith<T extends string>(name: string, choices: Record<T, BotDeviceAccess>) {
    const owner = await computer(name)
    const bots = owner.mms.personalBots!
    vi.spyOn(bots, 'enqueueChat').mockResolvedValue(undefined as never)
    const ids = {} as Record<T, string>
    for (const [bot, access] of Object.entries(choices) as Array<[T, BotDeviceAccess]>)
      ids[bot] = (await bots.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: bot, description: bot, clientRequestId: `${name}-${bot}`, access })).bot.id
    return { owner, ids }
  }

  /** `device` pairs with `owner` and connects: its id there, and the bots it can open. */
  async function pair(owner: Computer, device: Computer) {
    const invite = await owner.dispatch('netEngine.invite', { way: 'lan' }, true)
    const stop = approveAll(owner)
    let host: NodeId
    try {
      host = ((await device.dispatch('netEngine.join', { ticket: invite.uri, back: false }, true)) as { node: NodeId }).node
    } finally {
      stop()
    }
    await fabric.connect(device, host)
    /** Whether the device opens the bot: refused, it is told what it is told of a bot that is not there. */
    const opens = async (botId: string): Promise<boolean> => {
      try {
        await device.mms.netEngine.client(host).rpc('bridge.bot.open', { botId }, { id: newId('rpc'), deadlineMs: 10_000 })
        return true
      } catch (error) {
        if ((error as { code?: string }).code !== 'stream_unknown') throw error
        return false
      }
    }
    return { node: rowFor(owner, device)!.localId, host, opens }
  }

  const forDevice = async (owner: Computer, node: NodeId) => ((await owner.dispatch('bots.forDevice.get', { node }, true)) as BotsForDeviceView).bots
  const setFor = async (owner: Computer, node: NodeId, botIds: string[]) => ((await owner.dispatch('bots.forDevice.set', { node, botIds }, true)) as BotsForDeviceView).bots
  const on = (bots: BotsForDeviceView['bots']) => bots.filter((bot) => bot.on).map((bot) => bot.botId)

  it('reaches a phone paired later at once, with nothing asked; every other bot does not', async () => {
    const { owner, ids } = await ownerWith('every-owner', { Shared: { mode: 'every_device' }, Private: { mode: 'this_computer' } })
    const hello = vi.spyOn(EngineClient.prototype, 'hello').mockImplementation(async function (this: EngineClient, name) {
      const reply = await (this as unknown as { exchange: (...args: unknown[]) => Promise<{ header: Record<string, unknown> }> }).exchange(
        'mousse.hello', { t: 'hello', proto: 1, name, deviceKind: 'phone', features: ['one-way', 'access-ask'] }, [], { deadlineMs: 10_000, until: 'hello', keepOpen: true }
      )
      return { name: String(reply.header.name ?? ''), features: [] }
    })
    try {
      const phone = await computer('every-phone')
      const { node, opens } = await pair(owner, phone)
      await eventually(() => expect(owner.mms.netEngine.status().devices.find((row) => row.node === node)?.deviceKind).toBe('phone'))
      expect(await opens(ids.Shared)).toBe(true)
      expect(await opens(ids.Private)).toBe(false)
      const bots = await forDevice(owner, node)
      expect(bots.find((bot) => bot.botId === ids.Shared)).toMatchObject({ name: 'Shared', look: { colour: 'teal' }, on: true, every: true })
      expect(bots.find((bot) => bot.botId === ids.Private)).toMatchObject({ on: false })
      expect(bots.map((bot) => bot.botId)).toEqual(owner.mms.personalBots!.service.list().bots.map((bot) => bot.id))
    } finally {
      hello.mockRestore()
    }
  }, 60_000)

  it('New bot starts from the last new bot: on every device only when that one is', async () => {
    const { owner, ids } = await ownerWith('last-owner', { Private: { mode: 'this_computer' }, Shared: { mode: 'every_device' } })
    const last = async () => ((await owner.dispatch('bots.model.choices', {}, true)) as { lastEveryDevice?: true }).lastEveryDevice
    expect(await last()).toBe(true)
    await owner.dispatch('bots.devices.set', { botId: ids.Shared, access: { mode: 'this_computer' } }, true)
    await owner.dispatch('bots.devices.set', { botId: ids.Private, access: { mode: 'every_device' } }, true)
    expect(await last()).toBeUndefined()
  }, 60_000)

  it('one device taken out of it stays out, also after a restart; removed and paired again it starts fresh', async () => {
    const { owner, ids } = await ownerWith('except-owner', { Shared: { mode: 'every_device' }, Other: { mode: 'every_device' } })
    const [laptop, tablet] = [await computer('except-laptop'), await computer('except-tablet')]
    const first = await pair(owner, laptop)
    const second = await pair(owner, tablet)
    expect(on(await setFor(owner, first.node, [ids.Other]))).toEqual([ids.Other])
    expect(await first.opens(ids.Shared)).toBe(false)
    expect(await first.opens(ids.Other)).toBe(true)
    // The other device keeps both, and so does one paired from here on.
    expect(await second.opens(ids.Shared)).toBe(true)
    expect(await (await pair(owner, await computer('except-later'))).opens(ids.Shared)).toBe(true)

    await fabric.restartEngine(owner)
    await fabric.connect(laptop, first.host)
    expect(await first.opens(ids.Shared)).toBe(false)
    expect(await first.opens(ids.Other)).toBe(true)
    const stored = JSON.parse(readFileSync(join(owner.mms.botDeviceAccess.path), 'utf8')) as { bots: Record<string, unknown> }
    expect(stored.bots[ids.Shared]).toEqual({ mode: 'every_device', except: [owner.mms.netEngine.deviceKey(first.node)] })

    await owner.dispatch('netEngine.remove', { node: first.node }, true)
    expect(owner.mms.botDeviceAccess.get(ids.Shared).access).toEqual({ mode: 'every_device' })
    await laptop.dispatch('netEngine.remove', { node: first.host }, true).catch(() => undefined)
    const again = await pair(owner, laptop)
    expect(await again.opens(ids.Shared)).toBe(true)
  }, 90_000)

  it('a device whose bots are Off gets exactly the bots set, none ticked for it before', async () => {
    const { owner, ids } = await ownerWith('off-owner', { Old: { mode: 'this_computer' }, Every: { mode: 'every_device' }, New: { mode: 'this_computer' } })
    const { node, opens } = await pair(owner, await computer('off-laptop'))
    owner.mms.botDeviceAccess.set(ids.Old, { mode: 'chosen', nodes: [node] })
    await owner.dispatch('bridge.policy', { node, bots: 'off' }, true)
    const level = () => owner.mms.net.runtime().policy.get(node).bots
    expect(on(await forDevice(owner, node))).toEqual([])

    // Nothing on: the level stays Off, and the old tick is gone too.
    expect(on(await setFor(owner, node, []))).toEqual([])
    expect(level()).toBe('off')
    owner.mms.botDeviceAccess.set(ids.Old, { mode: 'chosen', nodes: [node] })

    expect(on(await setFor(owner, node, [ids.New]))).toEqual([ids.New])
    expect(level()).toBe('use')
    expect([await opens(ids.Old), await opens(ids.Every), await opens(ids.New)]).toEqual([false, false, true])

    // Full stays Full.
    await owner.dispatch('bridge.policy', { node, bots: 'full' }, true)
    await setFor(owner, node, [ids.Old, ids.Every])
    expect(level()).toBe('full')
    expect([await opens(ids.Old), await opens(ids.Every), await opens(ids.New)]).toEqual([true, true, false])
  }, 60_000)

  it('refuses a bot or a device that is not there, and a blocked device, with nothing saved', async () => {
    const { owner, ids } = await ownerWith('refuse-owner', { Shared: { mode: 'every_device' } })
    const { node } = await pair(owner, await computer('refuse-laptop'))
    const stored = () => readFileSync(owner.mms.botDeviceAccess.path, 'utf8')
    const before = stored()
    await expect(setFor(owner, node, [ids.Shared, 'bot-ffffffffffff'])).rejects.toMatchObject({ code: 'bot_not_found' })
    await expect(setFor(owner, newId('node') as NodeId, [ids.Shared])).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(forDevice(owner, newId('node') as NodeId)).rejects.toMatchObject({ code: 'invalid_params' })
    await owner.dispatch('bridge.policy', { node, blocked: true }, true)
    await expect(setFor(owner, node, [ids.Shared])).rejects.toMatchObject({ code: 'conflict' })
    expect(on(await forDevice(owner, node))).toEqual([])
    expect(stored()).toBe(before)
  }, 60_000)

  /** A device of the owner's own network (the older networking), known only from its signed roster. */
  async function rosterDevice(owner: Computer, name: string): Promise<NodeId> {
    const identity = owner.mms.net.runtime().identity
    const node = newId('node') as NodeId
    identity.issueNodeDelegation({ node, keys: (await computer(`${name}-keys`)).mms.net.runtime().keys.nodeKeys(), name, caps: ['read'] })
    return node
  }
  /** While `during` runs, the owner's signed roster can't be read, and nothing says so; the pairings still can. */
  async function rosterUnread(owner: Computer, during: () => Promise<void> | void) {
    const unread = vi.spyOn(owner.mms.net.runtime().identity, 'roster').mockReturnValue(undefined)
    try {
      await during()
    } finally {
      unread.mockRestore()
    }
  }
  const storedFor = (owner: Computer, botId: string) => (JSON.parse(readFileSync(owner.mms.botDeviceAccess.path, 'utf8')) as { bots: Record<string, unknown> }).bots[botId]

  it('a device whose list can\'t be read now is not taken for one that is gone: it stays left out, and leaves the choice once it is really removed', async () => {
    const { owner, ids } = await ownerWith('half-owner', { Shared: { mode: 'every_device' } })
    await pair(owner, await computer('half-laptop'))
    const tablet = await rosterDevice(owner, 'half-tablet')
    owner.mms.botDeviceAccess.set(ids.Shared, { mode: 'every_device', except: [tablet] })
    owner.mms.peers.changed()
    expect(storedFor(owner, ids.Shared)).toEqual({ mode: 'every_device', except: [tablet] })
    await rosterUnread(owner, () => {
      // A device comes or goes meanwhile: the devices are looked at again.
      owner.mms.peers.changed()
      expect(storedFor(owner, ids.Shared)).toEqual({ mode: 'every_device', except: [tablet] })
    })
    expect(owner.mms.botReach!.canReach(ids.Shared, tablet)).toBe(false)
    owner.mms.net.runtime().identity.revoke(tablet)
    owner.mms.peers.changed()
    expect(storedFor(owner, ids.Shared)).toEqual({ mode: 'every_device' })
  }, 60_000)

  /** About's Devices, and a choice saved from it as the page saves one: with the devices it showed. */
  const viewOf = (owner: Computer, botId: string) => owner.dispatch('bots.devices.get', { botId }, true) as Promise<BotDevicesView>
  const saveFrom = (owner: Computer, botId: string, view: BotDevicesView, access: BotDeviceAccess) =>
    owner.dispatch('bots.devices.set', { botId, access, listed: view.devices.map((device) => device.node) }, true)

  it('a choice saved from a page that could not list a device changes nothing of it, though it is listed again by then', async () => {
    const { owner, ids } = await ownerWith('stale-owner', { Shared: { mode: 'every_device' }, Picked: { mode: 'this_computer' } })
    const laptop = await pair(owner, await computer('stale-laptop'.padEnd(23, '-')))
    const tablet = await pair(owner, await computer('stale-tablet'.padEnd(23, '-')))
    await setFor(owner, laptop.node, [ids.Picked])
    await owner.mms.netEngine.stop()
    const [shared, picked] = [await viewOf(owner, ids.Shared), await viewOf(owner, ids.Picked)]
    expect([shared.devices, picked.devices]).toEqual([[], []])
    await owner.mms.netEngine.enable()
    await saveFrom(owner, ids.Shared, shared, { mode: 'every_device' })
    await saveFrom(owner, ids.Picked, picked, { mode: 'chosen', nodes: [tablet.node] })
    const reach = owner.mms.botReach!
    expect([reach.canReach(ids.Shared, laptop.node), reach.canReach(ids.Shared, tablet.node)]).toEqual([false, true])
    expect([reach.canReach(ids.Picked, laptop.node), reach.canReach(ids.Picked, tablet.node)]).toEqual([true, true])
    // Listed, it is the owner's word again.
    await saveFrom(owner, ids.Picked, await viewOf(owner, ids.Picked), { mode: 'chosen', nodes: [tablet.node] })
    expect(reach.canReach(ids.Picked, laptop.node)).toBe(false)
  }, 60_000)

  it('a device blocked while its own change of a bot\'s devices runs saves nothing from then on', async () => {
    const { owner, ids } = await ownerWith('race-owner', { Shared: { mode: 'every_device' } })
    const laptop = await computer('race-laptop'.padEnd(23, '-'))
    const { node, host } = await pair(owner, laptop)
    const tablet = await pair(owner, await computer('race-tablet'.padEnd(23, '-')))
    await owner.dispatch('bridge.policy', { node, bots: 'full' }, true)
    const read = owner.mms.botReach!.devices
    let whenBlocked: unknown
    const ran = vi.spyOn(owner.mms.botDeviceAccess, 'set')
    // The owner blocks it while its call reads the devices.
    vi.spyOn(owner.mms.botReach!, 'devices').mockImplementation(async (prefer) => {
      if (prefer === node && !whenBlocked) {
        owner.mms.net.runtime().policy.set(node, { blocked: true })
        whenBlocked = storedFor(owner, ids.Shared)
      }
      return read(prefer)
    })
    await laptop.mms.netEngine.client(host).rpc('bots.devices.set', { botId: ids.Shared, access: { mode: 'every_device', except: [tablet.node] } }, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 10_000 }).catch(() => undefined)
    // It was let in and ran: the block found it at work.
    expect(whenBlocked).toBeDefined()
    expect(ran).toHaveBeenCalledTimes(1)
    expect(storedFor(owner, ids.Shared)).toEqual(whenBlocked)
  }, 60_000)

  it('with networking off, a device still paired loses nothing it sent, and one left out or picked stays so', async () => {
    const { owner, ids } = await ownerWith('asleep-owner', { Shared: { mode: 'every_device' }, Picked: { mode: 'this_computer' }, Other: { mode: 'every_device' } })
    const laptop = await computer('asleep-laptop'.padEnd(23, '-'))
    const { node, host } = await pair(owner, laptop)
    await setFor(owner, node, [ids.Shared, ids.Picked])
    await owner.dispatch('bridge.policy', { node, bots: 'full' }, true)
    const call = (method: string, params: Record<string, unknown>) => laptop.mms.netEngine.client(host).rpc(method, params, { id: newId('rpc'), idem: newId('rpc'), deadlineMs: 10_000 }) as Promise<Record<string, unknown>>
    const data = Buffer.from('notes')
    const staged: string[] = []
    for (const botId of [ids.Shared, ids.Picked])
      staged.push((await call('bots.stage', { botId, clientRequestId: `asleep-stage-${botId}`, offset: 0, dataB64: data.toString('base64'), name: 'notes.txt', size: data.length })).stage as string)
    const withdraw = vi.spyOn(owner.mms.personalBots!.service, 'withdrawQueued')
    await owner.mms.netEngine.stop()
    // What reaches what changes meanwhile, so what each device sent is looked at again.
    await owner.dispatch('bots.devices.set', { botId: ids.Other, access: { mode: 'this_computer' } }, true)
    const lost = withdraw.mock.calls.at(-1)![0]
    expect([lost(ids.Shared, node), lost(ids.Picked, node)]).toEqual([false, false])
    expect([owner.mms.botReach!.canReach(ids.Picked, node), owner.mms.botReach!.canReach(ids.Other, node)]).toEqual([true, false])
    await fabric.back(owner)
    await fabric.connect(laptop, host)
    for (const [index, botId] of [ids.Shared, ids.Picked].entries())
      await call('bots.chat.send', { botId, text: 'Here', clientRequestId: `asleep-${index}`, staged: [staged[index]] })
  }, 90_000)

  it('All my devices, saved again while a device left out is not listed, keeps that device out', async () => {
    const { owner, ids } = await ownerWith('unlisted-owner', { Shared: { mode: 'every_device' } })
    const laptop = await pair(owner, await computer('unlisted-laptop'))
    await setFor(owner, laptop.node, [])
    await owner.mms.netEngine.stop()
    await owner.dispatch('bots.devices.set', { botId: ids.Shared, access: { mode: 'every_device' } }, true)
    await owner.mms.netEngine.enable()
    expect(owner.mms.botReach!.canReach(ids.Shared, laptop.node)).toBe(false)
    // Listed again, the same choice lets it in: the owner sees it was left out.
    await saveFrom(owner, ids.Shared, await viewOf(owner, ids.Shared), { mode: 'every_device' })
    expect(owner.mms.botReach!.canReach(ids.Shared, laptop.node)).toBe(true)
  }, 60_000)

  it('a job held to a device runs at the narrowest mode while it can\'t be told whether the device is still the owner\'s; nothing it sent is dropped', async () => {
    const { owner, ids } = await ownerWith('held-owner', { Shared: { mode: 'every_device' } })
    const laptop = await pair(owner, await computer('held-laptop'))
    const tablet = await rosterDevice(owner, 'held-tablet')
    const policy = owner.mms.net.runtime().policy
    for (const node of [laptop.node, tablet]) policy.set(node, { maxPermissionMode: 'full' })
    const withdraw = vi.spyOn(owner.mms.personalBots!.service, 'withdrawQueued')
    // As the service asks it at each change; asked again later, nothing having changed.
    policy.set(tablet, { terminal: true })
    const asked = withdraw.mock.calls.at(-1)![0]
    const mode = (node: NodeId) => owner.mms.scheduled.permissionRequestNow({ permissionMode: 'full', permissionCeiling: 'full', heldTo: { botId: ids.Shared, node, limit: 'full' } })
    expect([mode(laptop.node), mode(tablet)]).toEqual(['full', 'full'])
    await rosterUnread(owner, () => {
      // The pairing is one of the owner's devices either way.
      expect([mode(laptop.node), mode(tablet)]).toEqual(['full', 'ask'])
      expect(owner.mms.botReach!.canReach(ids.Shared, tablet)).toBe(false)
      expect([asked(ids.Shared, laptop.node), asked(ids.Shared, tablet)]).toEqual([false, false])
    })
    expect(mode(tablet)).toBe('full')
    // With the engine stopped too, the pairing is still kept, so it is still known; the roster's device is not.
    await owner.mms.netEngine.stop()
    await rosterUnread(owner, () => {
      expect([mode(laptop.node), mode(tablet)]).toEqual(['full', 'ask'])
      expect([asked(ids.Shared, laptop.node), asked(ids.Shared, tablet)]).toEqual([false, false])
    })
    await owner.mms.netEngine.enable()
    expect([mode(laptop.node), mode(tablet)]).toEqual(['full', 'full'])
    owner.mms.net.runtime().identity.revoke(tablet)
    expect(mode(tablet)).toBe('ask')
    expect(withdraw.mock.calls.at(-1)![0](ids.Shared, tablet)).toBe(true)
  }, 60_000)

  it('a stop between a device\'s list and its level leaves it at Off with the new list', async () => {
    const { owner, ids } = await ownerWith('cut-owner', { Old: { mode: 'this_computer' }, Every: { mode: 'every_device' }, New: { mode: 'this_computer' } })
    const laptop = await computer('cut-laptop')
    const { node, host, opens } = await pair(owner, laptop)
    owner.mms.botDeviceAccess.set(ids.Old, { mode: 'chosen', nodes: [node] })
    await owner.dispatch('bridge.policy', { node, bots: 'off' }, true)
    const level = vi.spyOn(owner.mms.net.runtime().policy, 'set').mockImplementationOnce(() => { throw new Error('stopped here') })
    await expect(setFor(owner, node, [ids.New])).rejects.toThrow()
    level.mockRestore()
    await fabric.restartEngine(owner)
    await fabric.connect(laptop, host)
    expect(owner.mms.net.runtime().policy.get(node).bots).toBe('off')
    expect(on(await forDevice(owner, node))).toEqual([])
    // Raised by hand after it, the device gets the list that was set, never the older ticks.
    await owner.dispatch('bridge.policy', { node, bots: 'use' }, true)
    expect([await opens(ids.Old), await opens(ids.Every), await opens(ids.New)]).toEqual([false, false, true])
  }, 90_000)

  it('two devices\' lists set at the same time are both kept', async () => {
    const { owner, ids } = await ownerWith('both-owner', { One: { mode: 'every_device' }, Two: { mode: 'this_computer' } })
    const first = await pair(owner, await computer('both-laptop'))
    const second = await pair(owner, await computer('both-tablet'))
    await Promise.all([setFor(owner, first.node, [ids.Two]), setFor(owner, second.node, [ids.One, ids.Two])])
    expect([await first.opens(ids.One), await first.opens(ids.Two)]).toEqual([false, true])
    expect([await second.opens(ids.One), await second.opens(ids.Two)]).toEqual([true, true])
  }, 60_000)
})
