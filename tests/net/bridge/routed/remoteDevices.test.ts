/**
 * Settings → Devices of another computer, over two real daemons linked by Bridge. The owner decides from its own row
 * for the caller: Full control changes its devices, anything else only reads them; a change that ends the caller's
 * own Full control there needs `confirmed`; a change made against an older revision is refused with the current row;
 * an agent's call is refused; the read carries nothing but what the page shows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { accessPreset, type AccessPresetId } from '../../../../src/shared/net/accessPresets'
import { ROUTED_AGENT_KEY, ROUTED_METHODS } from '../../../../src/shared/bridge/routed'
import type { RemoteDevicesReceipt, RemoteDevicesView } from '../../../../src/shared/bridge/remoteDevices'
import { cleanupAll, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
}, 120_000)
afterAll(cleanupAll)

/** What the owner lets the caller do, set on the owner as its own Devices page would. */
const level = (id: AccessPresetId) => t.owner.net.request('bridge.policy', { node: t.callerNode, ...accessPreset(id).fields })
const stored = () => t.owner.net.runtime().policy.get(t.callerNode)
const read = () => t.dispatch('devices.read', { node: t.node }) as Promise<RemoteDevicesView>
const callerRow = async () => (await read()).devices.find((row) => row.caller)!
const write = (method: string, params: Record<string, unknown>) =>
  t.dispatch(method, { node: t.node, ...params }) as Promise<RemoteDevicesReceipt>

beforeEach(async () => {
  await level('full')
  await t.owner.net.request('bridge.workOnThreads', { enabled: true })
})

describe('Settings → Devices of another computer', () => {
  it('reads its devices with the caller marked, and nothing the page does not show', async () => {
    const view = await read()
    expect(view.level).toBe('full')
    expect(view.workOnThreads.on).toBe(true)
    const row = view.devices.find((entry) => entry.caller)!
    expect(row.device).toBe(t.callerNode)
    expect(row.policy.terminal).toBe(true)
    // Only these fields travel: no keys, addresses, routes or route kinds, SSH records or invitations.
    const allowed = new Set(['device', 'name', 'kind', 'direction', 'online', 'version', 'platform', 'policy', 'revision', 'caller', 'pending', 'removing'])
    for (const entry of view.devices) for (const key of Object.keys(entry)) expect(allowed, key).toContain(key)
    expect(Object.keys(view).sort()).toEqual(['devices', 'level', 'v', 'workOnThreads'])
    // No device of the owner is listed by its own entry: the owner itself is not on its own page.
    expect(view.devices.some((entry) => entry.device === t.node)).toBe(false)
  }, 60_000)

  it('shows a caller below Full control read-only, and refuses its changes without touching anything', async () => {
    await level('work')
    expect((await read()).level).toBe('read')
    const before = stored()
    const row = await callerRow()
    const refused = await t.refused(write('devices.policy', { device: row.device, change: { bots: 'off' }, revision: row.revision }))
    expect(JSON.stringify(refused)).toContain('full_control_needed')
    const blocked = await t.refused(write('devices.workOnThreads', { enabled: false, revision: (await read()).workOnThreads.revision, confirmed: true }))
    expect(JSON.stringify(blocked)).toContain('full_control_needed')
    expect(stored()).toEqual(before)
    expect(t.owner.net.nodePolicyConfig().workOnThreads).not.toBe(false)
  }, 60_000)

  it('applies a Full control change there and answers with the stored row', async () => {
    const row = await callerRow()
    const receipt = await write('devices.policy', { device: row.device, change: { bots: 'use' }, revision: row.revision })
    expect(receipt.applied).toBe(true)
    expect(receipt.device?.policy.bots).toBe('use')
    expect(receipt.device?.revision).not.toBe(row.revision)
    expect(stored().bots).toBe('use')
  }, 60_000)

  it('refuses a change that ends its own Full control unless a person confirmed it', async () => {
    const row = await callerRow()
    const cut = await t.refused(write('devices.policy', { device: row.device, change: { terminal: false }, revision: row.revision }))
    expect(cut.code).toBe('needs_confirm')
    expect(stored().terminal).toBe(true)
    const off = await t.refused(write('devices.workOnThreads', { enabled: false, revision: (await read()).workOnThreads.revision }))
    expect(off.code).toBe('needs_confirm')
    expect(t.owner.net.nodePolicyConfig().workOnThreads).not.toBe(false)

    // Confirmed, it applies, and the call that made it still gets its receipt, though it no longer has Full control there.
    const receipt = await write('devices.policy', { device: row.device, change: { terminal: false }, revision: row.revision, confirmed: true })
    expect(receipt).toMatchObject({ applied: true, cut: true, device: { device: row.device, policy: { terminal: false } } })
    expect(stored().terminal).toBe(false)
    expect((await read()).level).toBe('read')
  }, 60_000)

  it('answers a confirmed "Let my other devices work here" off with its receipt, then shares nothing', async () => {
    const revision = (await read()).workOnThreads.revision
    const receipt = await write('devices.workOnThreads', { enabled: false, revision, confirmed: true })
    expect(receipt).toMatchObject({ applied: true, cut: true, workOnThreads: { on: false } })
    expect(t.owner.net.nodePolicyConfig().workOnThreads).toBe(false)
    expect(JSON.stringify(await t.refused(read()))).toContain('forbidden')
  }, 60_000)

  it('refuses a change made against an older revision, with the row as it is now', async () => {
    const row = await callerRow()
    // Changed on the owner meanwhile.
    await t.owner.net.request('bridge.policy', { node: t.callerNode, bots: 'off' })
    const refused = await t.refused(write('devices.policy', { device: row.device, change: { bots: 'full' }, revision: row.revision }))
    expect(refused.code).toBe('changed_there')
    expect(stored().bots).toBe('off')
    // Read again, the page shows what is stored there now.
    expect((await callerRow()).policy.bots).toBe('off')
  }, 60_000)

  it("refuses an agent's call: the rows take no agent mark", () => {
    const method = t.insideOwner.routes.methodFor('devices.policy', ROUTED_METHODS['devices.policy']!)
    expect(() =>
      method.validate!({
        device: t.callerNode,
        change: { bots: 'off' },
        revision: 'x',
        [ROUTED_AGENT_KEY]: { thread: 't', run: 'r', title: 'Agent', hops: 1, mode: 'full' }
      })
    ).toThrow(/does not take agent/)
  })
})
