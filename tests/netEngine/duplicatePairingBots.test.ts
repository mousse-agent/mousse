import { afterAll, describe, expect, it } from 'vitest'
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

  it('keeps bot access when a stale duplicate pairing is blocked, and forgets it with the last one or with the device', async ({ onTestFinished }) => {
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
    // Give the stale duplicate a newer pairedAt to verify activeDeviceNode also skips blocked rows.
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

    owner.mms.net.runtime().policy.set(working.localId, { bots: 'full', maxPermissionMode: 'full', blocked: false })
    owner.mms.net.runtime().policy.set(stale.localId, { bots: 'full', maxPermissionMode: 'full', blocked: false })
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [working.localId] })

    const key = owner.mms.netEngine.deviceKey(working.localId)
    // Blocking the stale duplicate must not wipe the device key or keep resolving to the blocked row.
    await owner.mms.netEngine.setPolicy(stale.localId, { blocked: true })
    expect(owner.mms.netEngine.activeDeviceNode(key)).toBe(working.localId)
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [working.localId] })
    expect(owner.mms.botReach!.canReach(botId, working.localId)).toBe(true)
    expect(owner.mms.botReach!.canReach(botId, stale.localId)).toBe(false)

    // Blocking the last remaining unblocked pairing still forgets the device's bot access.
    await owner.mms.netEngine.setPolicy(working.localId, { blocked: true })
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [] })
    expect(owner.mms.botReach!.canReach(botId, working.localId)).toBe(false)

    // Removing the device takes both pairings, and its bot access with them.
    await owner.mms.netEngine.setPolicy(working.localId, { blocked: false })
    owner.mms.net.runtime().policy.set(working.localId, { bots: 'full' })
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [working.localId] })
    await owner.dispatch('netEngine.remove', { node: stale.localId }, true)
    expect(owner.mms.netEngine.status().devices).toEqual([])
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [] })
  }, 120_000)

  it('prefers an unblocked pairing with bots enabled over a newer unblocked pairing with bots off', async ({ onTestFinished }) => {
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
    owner.mms.net.runtime().policy.set(manual.localId, { bots: 'full', maxPermissionMode: 'full', blocked: false })
    owner.mms.net.runtime().policy.set(auto.localId, { bots: 'off', maxPermissionMode: 'accept_edits', blocked: false })
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [manual.localId] })

    const key = owner.mms.netEngine.deviceKey(manual.localId)
    expect(key).toMatch(/^cmp_/)
    expect(owner.mms.netEngine.activeDeviceNode(key)).toBe(manual.localId)
    expect(owner.mms.botReach!.canReach(botId, manual.localId)).toBe(true)
    expect(owner.mms.botReach!.canReach(botId, auto.localId)).toBe(false)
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

    owner.mms.net.runtime().policy.set(manual.localId, { bots: 'full', maxPermissionMode: 'full', blocked: false })
    owner.mms.net.runtime().policy.set(auto.localId, { bots: 'off', maxPermissionMode: 'accept_edits', blocked: false })
    owner.mms.botDeviceAccess.set(botId, { mode: 'chosen', nodes: [manual.localId] })

    await owner.mms.netEngine.setAutomaticComputers(false)
    expect(owner.mms.botDeviceAccess.get(botId).access).toEqual({ mode: 'chosen', nodes: [manual.localId] })
    expect(owner.mms.botReach!.canReach(botId, manual.localId)).toBe(true)
  }, 120_000)
})
