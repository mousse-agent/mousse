import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { Fabric, type Computer } from './checks/harness'

let made = 0

describe('bot access with duplicate pairings for one computer', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 120_000)

  function computer(name: string, devices = fabric): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    devices.network.routes.set(identity, [`tcp://192.168.77.${++made}:47100`])
    devices.network.ports.set(identity, 47100)
    return devices.computer(name)
  }

  it('keeps bot access while a pairing of the device is blocked, and forgets it only when the device is removed', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const endpoint = '1'.repeat(64)
    const owner = await computer('dup-owner', fabric)
    const botId = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Keeper', description: 'Tracks work', clientRequestId: 'dup-bot-1' })).bot.id

    // Two serving pairing rows for the same peer endpoint (a stale duplicate and the working row).
    const working = owner.mms.netEngine.pair({
      endpoint,
      fingerprint: endpoint.slice(0, 8),
      grant: '9401',
      name: 'agibook',
      state: 'connected'
    })
    // The stale duplicate is the newer one, and blocked below.
    const stale = owner.mms.netEngine.pair({
      endpoint,
      fingerprint: endpoint.slice(0, 8),
      grant: '9402',
      name: 'agibook (old)',
      state: 'connected'
    })
    expect(stale.localId).not.toBe(working.localId)
    expect(owner.mms.netEngine.deviceKey(stale.localId)).toMatch(/^cmp_/)
    expect(owner.mms.netEngine.deviceKey(stale.localId)).toBe(owner.mms.netEngine.deviceKey(working.localId))

    owner.mms.net.runtime().policy.set(working.localId, { maxPermissionMode: 'full', blocked: false })
    owner.mms.net.runtime().policy.set(stale.localId, { maxPermissionMode: 'full', blocked: false })
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [working.localId] })

    // Blocking the stale duplicate must not wipe the device key or keep resolving to the blocked row.
    await owner.mms.netEngine.setPolicy(stale.localId, { blocked: true })
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [working.localId] })
    expect(owner.mms.botReach!.canReach(botId, working.localId)).toBe(true)
    expect(owner.mms.botReach!.canReach(botId, stale.localId)).toBe(false)

    // Blocking the last pairing shuts the device out and keeps its choice; only removing the device forgets that.
    const stored = () => (JSON.parse(readFileSync(owner.mms.botDeviceAccess.path, 'utf8')) as { bots: Record<string, unknown> }).bots[botId]
    const key = owner.mms.netEngine.deviceKey(working.localId)
    await owner.mms.netEngine.setPolicy(working.localId, { blocked: true })
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [] })
    expect(owner.mms.botReach!.canReach(botId, working.localId)).toBe(false)
    expect(stored()).toEqual({ mode: 'chosen', nodes: [key] })

    // Remove takes every pairing with the device, and its bot access with them.
    await owner.dispatch('netEngine.remove', { node: stale.localId }, true)
    expect(owner.mms.netEngine.status().devices).toEqual([])
    expect(stored()).toEqual({ mode: 'chosen', nodes: [] })
  }, 120_000)

  it('turning a device off, on or down counts for every pairing with it', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const endpoint = '7'.repeat(64)
    const owner = await computer('both-owner', fabric)
    const pair = (grant: string) => owner.mms.netEngine.pair({ endpoint, fingerprint: endpoint.slice(0, 8), grant, name: 'agibook', state: 'connected' }).localId
    const [shown, other] = [pair('9001'), pair('9002')]
    const policy = owner.mms.net.runtime().policy
    for (const node of [shown, other]) policy.set(node, accessPreset('full').fields)
    const change = (fields: Record<string, unknown>) => owner.dispatch('bridge.policy', { node: shown, ...fields }, true)

    await change({ blocked: true })
    expect([shown, other].map((node) => policy.isBlocked(node))).toEqual([true, true])
    await change({ blocked: false })
    expect([shown, other].map((node) => policy.isBlocked(node))).toEqual([false, false])
    await change(accessPreset('view').fields)
    for (const node of [shown, other]) expect(policy.get(node)).toMatchObject(accessPreset('view').fields)
  }, 120_000)

  it('a device kept from bots by an earlier version on one of its two pairings keeps the bots it used on the other', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const endpoint = '2'.repeat(64)
    const owner = await computer('pref-owner', fabric)
    const botId = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Helper', description: 'Helps', clientRequestId: 'dup-bot-2' })).bot.id

    const manual = owner.mms.netEngine.pair({
      endpoint,
      fingerprint: endpoint.slice(0, 8),
      grant: '9501',
      name: 'agibook',
      state: 'connected'
    })
    const auto = owner.mms.netEngine.pair({
      endpoint,
      fingerprint: endpoint.slice(0, 8),
      grant: '9502',
      name: 'agibook',
      state: 'connected',
      source: 'account',
      computerBinding: 'a'.repeat(64)
    })
    owner.mms.net.runtime().policy.set(manual.localId, { maxPermissionMode: 'full', blocked: false })
    owner.mms.net.runtime().policy.set(auto.localId, { maxPermissionMode: 'accept_edits', blocked: false })
    // The earlier version's own switch for bots, off on the second pairing.
    owner.mms.net.runtime().db.database.prepare("UPDATE net_node_policy SET bots='off' WHERE node=?").run(auto.localId)
    expect(owner.mms.botReach!.canReach(botId, auto.localId)).toBe(false)
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [manual.localId] })
    // The pairings are looked at again whenever one changes.
    await owner.dispatch('bridge.nickname', { node: manual.localId, name: 'Agi' }, true)

    // One device, one answer: it was using the bot.
    await vi.waitFor(() => expect(owner.mms.net.runtime().policy.botsOff()).toEqual([]))
    expect(owner.mms.botReach!.canReach(botId, manual.localId)).toBe(true)
    expect(owner.mms.botReach!.canReach(botId, auto.localId)).toBe(true)
  }, 120_000)

  it('a device taken out of a bot on every device stays out over every pairing with it, a later one too', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const endpoint = '4'.repeat(64)
    const owner = await computer('except-dup-owner', fabric)
    const bots = owner.mms.personalBots!.service
    const make = async (name: string) => (await bots.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `except-dup-${name}`, access: { mode: 'every_device' } })).bot.id
    const [out, kept] = [await make('Out'), await make('Kept')]
    const pair = (grant: string) => owner.mms.netEngine.pair({ endpoint, fingerprint: endpoint.slice(0, 8), grant, name: 'agibook', state: 'connected' }).localId
    const first = pair('9701')
    await owner.dispatch('bots.forDevice.set', { node: first, botIds: [kept] }, true)
    const second = pair('9702')
    const reaches = () => [first, second].map((node) => [owner.mms.botReach!.canReach(out, node), owner.mms.botReach!.canReach(kept, node)])
    expect(reaches()).toEqual([[false, true], [false, true]])
    // One device, listed once, on whichever pairing it is asked about.
    expect((await owner.mms.botReach!.devices()).filter((device) => device.name.startsWith('agibook'))).toHaveLength(1)
    // Its older pairing blocked: the other still leaves it out.
    await owner.mms.netEngine.setPolicy(first, { blocked: true })
    expect(reaches()[1]).toEqual([false, true])
  }, 120_000)

  it('a device taken out of a bot on every device stays out through Block, a Block that could not be saved, and Unblock', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    const endpoint = '5'.repeat(64)
    const owner = await computer('except-block-owner', fabric)
    const bots = owner.mms.personalBots!.service
    const make = async (name: string) => (await bots.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `except-block-${name}`, access: { mode: 'every_device' } })).bot.id
    const [out, kept] = [await make('Out'), await make('Kept')]
    const pair = (grant: string) => owner.mms.netEngine.pair({ endpoint, fingerprint: endpoint.slice(0, 8), grant, name: 'agibook', state: 'connected' }).localId
    const node = pair('9801')
    await owner.dispatch('bots.forDevice.set', { node, botIds: [kept] }, true)
    const reaches = (id = node) => [owner.mms.botReach!.canReach(out, id), owner.mms.botReach!.canReach(kept, id)]
    expect(reaches()).toEqual([false, true])

    // The disk refuses the block itself: the device is as it was, still left out.
    const policy = owner.mms.net.runtime().policy
    const save = vi.spyOn(policy, 'set').mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(owner.mms.netEngine.setPolicy(node, { blocked: true })).rejects.toThrow('disk full')
    save.mockRestore()
    expect(policy.get(node).blocked).toBe(false)
    expect(reaches()).toEqual([false, true])

    await owner.dispatch('bridge.policy', { node, blocked: true }, true).catch(() => undefined)
    expect(policy.get(node)).toMatchObject({ blocked: true, bots: 'off' })
    expect(reaches()).toEqual([false, false])
    await owner.dispatch('bridge.policy', { node, blocked: false }, true).catch(() => undefined)
    expect(reaches()).toEqual([false, true])
  }, 120_000)

  it('preserves bot access for a manual pairing when automatic computers are turned off', async ({ onTestFinished }) => {
    const fabric = new Fabric()
    onTestFinished(() => fabric.close())
    fabric.network.minor = 2
    fabric.network.features.push('account-computers')
    const endpoint = '3'.repeat(64)
    const owner = await computer('auto-off-owner', fabric)
    const botId = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Watcher', description: 'Watches', clientRequestId: 'dup-bot-3' })).bot.id

    const manual = owner.mms.netEngine.pair({
      endpoint,
      fingerprint: endpoint.slice(0, 8),
      grant: '9601',
      name: 'agibook',
      state: 'connected'
    })
    const auto = owner.mms.netEngine.pair({
      endpoint,
      fingerprint: endpoint.slice(0, 8),
      grant: '9602',
      name: 'agibook',
      state: 'connected',
      source: 'account',
      computerBinding: 'b'.repeat(64)
    })
    const key = owner.mms.netEngine.deviceKey(manual.localId)
    expect(key).toMatch(/^cmp_/)
    expect(owner.mms.netEngine.deviceKey(auto.localId)).toBe(key)

    owner.mms.net.runtime().policy.set(manual.localId, { maxPermissionMode: 'full', blocked: false })
    owner.mms.net.runtime().policy.set(auto.localId, { maxPermissionMode: 'accept_edits', blocked: false })
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [manual.localId] })

    owner.fake!.answer('account.status', () => ({ state: 'signed_out' }))
    owner.fake!.emit({ ev: 'account' })
    await vi.waitFor(() => expect(owner.mms.netEngine.status().devices.map((device) => device.node)).toEqual([manual.localId]), 10_000)
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [manual.localId] })
    expect(owner.mms.botReach!.canReach(botId, manual.localId)).toBe(true)
  }, 120_000)
})
